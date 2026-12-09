import { expect, test } from "bun:test";
import { readFile } from "node:fs/promises";

import { cleanup, harness, image, limits, rejectionReason } from "./harness.js";

// Kills: concurrent commands can register the same exec id on one lease.
test("rejects duplicate exec ids on a lease", async () => {
  const state = await harness({ delaySeconds: 2 });
  try {
    await state.backend.createUnit({ leaseId: "duplicate", kind: "terminal", limits, image });
    await state.backend.startUnit("duplicate");
    const args = {
      leaseId: "duplicate",
      invocationId: "same-id",
      argv: ["sleep-long"] as const,
      cwd: ".",
      env: {},
      stdin: null,
      limits,
      signal: new AbortController().signal,
    };
    const first = state.backend.execUnit(args);
    expect(await rejectionReason(state.backend.execUnit(args))).toContain("duplicate");
    await first;
  } finally {
    await cleanup(state.root);
  }
});

// Kills: spawn trusts an unvalidated invocation id that could collide with another marker or inject into argv.
test("rejects invalid invocation ids before spawning", async () => {
  const state = await harness();
  try {
    await state.backend.createUnit({
      leaseId: "unit-bad-invocation",
      kind: "terminal",
      limits,
      image,
    });
    await state.backend.startUnit("unit-bad-invocation");
    for (const invocationId of ["", "a b", "a@b", "a@@b", "../escape", "a\nb", "a\\b", "ünïcode"]) {
      expect(
        await rejectionReason(
          state.backend.execUnit({
            leaseId: "unit-bad-invocation",
            invocationId,
            argv: ["tool"],
            cwd: ".",
            env: {},
            stdin: null,
            limits,
            signal: new AbortController().signal,
          }),
        ),
      ).toContain("invalid invocation id");
    }
    expect((await readFile(state.argvLog, "utf8")).includes("setsid")).toBe(false);
  } finally {
    await cleanup(state.root);
  }
});

// Kills: the public stop skips id validation and runs cleanup with an untrusted marker or lease name.
test("stopInvocation rejects invalid ids without running cleanup", async () => {
  const state = await harness();
  try {
    await state.backend.createUnit({
      leaseId: "unit-stop-ids",
      kind: "terminal",
      limits,
      image,
    });
    await state.backend.startUnit("unit-stop-ids");
    expect(
      await rejectionReason(state.backend.stopInvocation("unit-stop-ids", "bad id")),
    ).toContain("invalid invocation id");
    expect(await rejectionReason(state.backend.stopInvocation("bad lease", "stop-inv"))).toContain(
      "invalid lease id",
    );
    expect((await readFile(state.argvLog, "utf8")).includes("cell-reap")).toBe(false);
  } finally {
    await cleanup(state.root);
  }
});

// Kills: the public stop addresses the wrong marker or never runs the invocation cleanup script.
test("stopInvocation proves the stop for the addressed invocation", async () => {
  const state = await harness({ runCleanupScript: true });
  try {
    await state.backend.createUnit({
      leaseId: "unit-stop-proven",
      kind: "terminal",
      limits,
      image,
    });
    await state.backend.startUnit("unit-stop-proven");
    expect(await state.backend.stopInvocation("unit-stop-proven", "stop-inv")).toBe("proven");
    const argv = (await readFile(state.argvLog, "utf8")).trimEnd().split("\n");
    expect(argv).toContain("cell-reap");
    expect(argv).toContain("cell-exec-stop-inv");
  } finally {
    await cleanup(state.root);
  }
});

// Kills: an unproven stop is reported proven so the slot escapes retirement.
test("stopInvocation reports unproven when the cleanup result proves nothing", async () => {
  const state = await harness({ cleanupToolMissing: true });
  try {
    await state.backend.createUnit({
      leaseId: "unit-stop-unproven",
      kind: "terminal",
      limits,
      image,
    });
    await state.backend.startUnit("unit-stop-unproven");
    expect(await state.backend.stopInvocation("unit-stop-unproven", "unproven-inv")).toBe(
      "unproven",
    );
  } finally {
    await cleanup(state.root);
  }
});
