import { expect, test } from "bun:test";
import { readFile } from "node:fs/promises";

import {
  argumentLogged,
  cleanup,
  FAKE_LOG_TEST_TIMEOUT_MS,
  harness,
  image,
  limits,
  rejectionReason,
  SLEEP_LONG_ENTERED,
} from "./harness.js";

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
test(
  "proves cleanup for a launched streaming invocation",
  async () => {
    const state = await harness({ delaySeconds: 1 });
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
      await argumentLogged(state.argvLog, SLEEP_LONG_ENTERED);
      expect(await state.backend.stopInvocation("stream-stop", "stop")).toBe("proven");
      expect(await readFile(state.argvLog, "utf8")).toContain("cgroup.kill");
      await Promise.all([
        new Response(stream.stdout).arrayBuffer(),
        new Response(stream.stderr).arrayBuffer(),
        stream.exited,
      ]);
    } finally {
      await cleanup(state.root);
    }
  },
  FAKE_LOG_TEST_TIMEOUT_MS,
);

// Kills: streaming child exit discards the leaf needed to prove cleanup.
test("marks the streaming invocation exited when its child exits", async () => {
  const state = await harness();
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
