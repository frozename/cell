import { expect, test } from "bun:test";
import { readFile } from "node:fs/promises";

import { cleanup, harness, image, limits, rejectionReason } from "./harness.js";

// Kills: streaming and buffered executions do not share the per-lease duplicate registry.
test("rejects a duplicate streaming exec id across both paths", async () => {
  const state = await harness({ delaySeconds: 1 });
  try {
    await state.backend.createUnit({
      leaseId: "stream-duplicate",
      kind: "terminal",
      limits,
      image,
    });
    const args = {
      leaseId: "stream-duplicate",
      execId: "same",
      argv: ["sleep-long"] as const,
      cwd: ".",
      env: {},
      stdin: null,
      limits,
      signal: new AbortController().signal,
    };
    const stream = await state.backend.spawnInStream(args);
    expect(await rejectionReason(state.backend.spawnIn(args))).toContain("duplicate");
    expect(await rejectionReason(state.backend.spawnInStream(args))).toContain("duplicate");
    await Promise.all([
      new Response(stream.stdout).arrayBuffer(),
      new Response(stream.stderr).arrayBuffer(),
      stream.exited,
    ]);
  } finally {
    await cleanup(state.root);
  }
});

// Kills: a launched streaming invocation is accepted as stopped before cleanup proves it.
test("proves cleanup for a launched streaming invocation", async () => {
  const state = await harness({ runCleanupScript: true, delaySeconds: 1 });
  try {
    await state.backend.createUnit({ leaseId: "stream-stop", kind: "terminal", limits, image });
    const stream = await state.backend.spawnInStream({
      leaseId: "stream-stop",
      execId: "stop",
      argv: ["sleep-long"],
      cwd: ".",
      env: {},
      stdin: null,
      limits,
      signal: new AbortController().signal,
    });
    const started = Date.now();
    expect(await state.backend.stopInvocation("stream-stop", "stop")).toBe("proven");
    expect(Date.now() - started).toBeGreaterThan(500);
    expect(await readFile(state.argvLog, "utf8")).toContain("cell-reap");
    await Promise.all([
      new Response(stream.stdout).arrayBuffer(),
      new Response(stream.stderr).arrayBuffer(),
      stream.exited,
    ]);
  } finally {
    await cleanup(state.root);
  }
});

// Kills: streaming child exit leaves the invocation launched and requires a nonexistent marker.
test("marks the streaming invocation exited when its child exits", async () => {
  const state = await harness({ runCleanupScript: true });
  try {
    await state.backend.createUnit({ leaseId: "stream-exited", kind: "terminal", limits, image });
    const stream = await state.backend.spawnInStream({
      leaseId: "stream-exited",
      execId: "exited",
      argv: ["tool"],
      cwd: ".",
      env: {},
      stdin: null,
      limits,
      signal: new AbortController().signal,
    });
    await Promise.all([
      new Response(stream.stdout).arrayBuffer(),
      new Response(stream.stderr).arrayBuffer(),
      stream.exited,
    ]);
    expect(await state.backend.stopInvocation("stream-exited", "exited")).toBe("proven");
  } finally {
    await cleanup(state.root);
  }
});
