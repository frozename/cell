import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

import {
  argumentLogged,
  argumentsLogged,
  cleanup,
  harness,
  image,
  limits,
  rejectionReason,
  SLEEP_LONG_ENTERED,
  SLEEP_LONG_RELEASE,
} from "./harness.js";

// Kills: a stop during registration permits the command to launch afterwards.
test("cancels a pending invocation before launch", async () => {
  const state = await harness();
  try {
    await state.backend.createUnit({ leaseId: "pending", kind: "terminal", limits, image });
    await state.backend.startUnit("pending");
    const execution = state.backend.execUnit({
      leaseId: "pending",
      execId: "pending-id",
      argv: ["tool"],
      cwd: ".",
      env: {},
      stdin: null,
      limits,
      signal: new AbortController().signal,
    });
    expect(await state.backend.stopInvocation("pending", "pending-id")).toBe("proven");
    expect(await rejectionReason(execution)).toContain("cancelled");
    expect((await readFile(state.argvLog, "utf8")).includes("setsid")).toBe(false);
  } finally {
    await cleanup(state.root);
  }
});

// Kills: an unknown exec id is accepted as a proven stop.
test("rejects an unknown exec id", async () => {
  const state = await harness();
  try {
    await state.backend.createUnit({ leaseId: "unknown", kind: "terminal", limits, image });
    await state.backend.startUnit("unknown");
    expect(await rejectionReason(state.backend.stopInvocation("unknown", "missing"))).toContain(
      "unknown exec id",
    );
    expect((await readFile(state.argvLog, "utf8")).includes("cell-reap")).toBe(false);
  } finally {
    await cleanup(state.root);
  }
});

// Kills: check and build leases allow a partial stop instead of requiring whole-unit cleanup.
test("refuses invocation stops for whole-unit lease kinds", async () => {
  const state = await harness();
  try {
    for (const kind of ["check", "build"] as const) {
      await state.backend.createUnit({ leaseId: kind, kind, limits, image });
      await state.backend.startUnit(kind);
      expect(await rejectionReason(state.backend.stopInvocation(kind, "missing"))).toContain(
        "whole-unit",
      );
    }
  } finally {
    await cleanup(state.root);
  }
});

// Kills: a launched invocation is reported stopped before its marker appears or its process exits.
test("waits for a launched process to exit before accepting an empty scan", async () => {
  const state = await harness({ runCleanupScript: true, sleepLongGate: true });
  const release = join(state.root, SLEEP_LONG_RELEASE);
  const execLimits = { ...limits, timeoutS: 30 };
  const launchSettled = new AbortController();
  const stopSettled = new AbortController();
  let execution: Promise<string> | undefined;
  let stop: Promise<string> | undefined;
  try {
    await state.backend.createUnit({ leaseId: "waiting", kind: "terminal", limits, image });
    await state.backend.startUnit("waiting");
    execution = rejectionReason(
      state.backend
        .execUnit({
          leaseId: "waiting",
          execId: "waiting-id",
          argv: ["sleep-long"],
          cwd: ".",
          env: {},
          stdin: null,
          limits: execLimits,
          signal: new AbortController().signal,
        })
        .finally(() => {
          launchSettled.abort();
        }),
    );
    await argumentLogged(state.argvLog, SLEEP_LONG_ENTERED, launchSettled.signal);
    expect(launchSettled.signal.aborted).toBe(false);

    stop = state.backend.stopInvocation("waiting", "waiting-id").then(
      (result) => {
        stopSettled.abort();
        return result;
      },
      (error: unknown) => {
        stopSettled.abort();
        return String(error);
      },
    );
    // A second scan means the first one found no marker while the process still runs, and the
    // stop kept scanning instead of accepting the empty result.
    await argumentsLogged(state.argvLog, "cell-reap", 2, stopSettled.signal);
    expect(stopSettled.signal.aborted).toBe(false);

    await writeFile(release, "");
    expect(await stop).toBe("proven");
    expect(await execution).toBe("resolved");
  } finally {
    await writeFile(release, "");
    await Promise.all([execution, stop]);
    await cleanup(state.root);
  }
});

// Kills: prefix-related exec ids share a marker and the cleanup scan kills the other invocation.
test("the real cleanup script preserves a process for a prefix-related exec id", async () => {
  const state = await harness({ runCleanupScript: true });
  const first = Bun.spawn({ cmd: ["/bin/sleep", "30"], stdout: "ignore", stderr: "ignore" });
  const second = Bun.spawn({ cmd: ["/bin/sleep", "30"], stdout: "ignore", stderr: "ignore" });
  try {
    await state.backend.createUnit({ leaseId: "prefix", kind: "terminal", limits, image });
    await state.backend.startUnit("prefix");
    for (const execId of ["inv-1", "inv-11"]) {
      await state.backend.execUnit({
        leaseId: "prefix",
        execId,
        argv: ["tool"],
        cwd: ".",
        env: {},
        stdin: null,
        limits,
        signal: new AbortController().signal,
      });
    }
    for (const [child, execId] of [
      [first, "inv-1"],
      [second, "inv-11"],
    ] as const) {
      const dir = join(state.root, "proc", String(child.pid));
      await mkdir(dir);
      await writeFile(
        join(dir, "stat"),
        `${String(child.pid)} (sleep) S 0 ${String(child.pid)} ${String(child.pid)} 0 0\n`,
      );
      await writeFile(
        join(dir, "cmdline"),
        `cell-exec-${createHash("sha256").update(execId).digest("hex")}`,
      );
      await writeFile(join(dir, "environ"), "");
      void child.exited.then(async () => {
        await rm(dir, { recursive: true, force: true });
      });
    }
    expect(await state.backend.stopInvocation("prefix", "inv-1")).toBe("proven");
    expect(
      await Promise.race([first.exited.then(() => true), Bun.sleep(500).then(() => false)]),
    ).toBe(true);
    expect(
      await Promise.race([second.exited.then(() => false), Bun.sleep(100).then(() => true)]),
    ).toBe(true);
  } finally {
    first.kill();
    second.kill();
    await Promise.all([first.exited, second.exited]);
    await cleanup(state.root);
  }
});

// Kills: concurrent commands can register the same exec id on one lease.
test("rejects duplicate exec ids on a lease", async () => {
  const state = await harness({ delaySeconds: 2 });
  try {
    await state.backend.createUnit({ leaseId: "duplicate", kind: "terminal", limits, image });
    await state.backend.startUnit("duplicate");
    const args = {
      leaseId: "duplicate",
      execId: "same-id",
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
test("rejects invalid exec ids before spawning", async () => {
  const state = await harness();
  try {
    await state.backend.createUnit({
      leaseId: "unit-bad-invocation",
      kind: "terminal",
      limits,
      image,
    });
    await state.backend.startUnit("unit-bad-invocation");
    for (const execId of [
      "",
      "a b",
      "a@b",
      "a@@b",
      "../escape",
      "a\nb",
      "a\\b",
      "ünïcode",
      "x".repeat(129),
    ]) {
      expect(
        await rejectionReason(
          state.backend.execUnit({
            leaseId: "unit-bad-invocation",
            execId,
            argv: ["tool"],
            cwd: ".",
            env: {},
            stdin: null,
            limits,
            signal: new AbortController().signal,
          }),
        ),
      ).toContain("invalid exec id");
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
    ).toContain("invalid exec id");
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
    await state.backend.execUnit({
      leaseId: "unit-stop-proven",
      execId: "stop-inv",
      argv: ["tool"],
      cwd: ".",
      env: {},
      stdin: null,
      limits,
      signal: new AbortController().signal,
    });
    expect(await state.backend.stopInvocation("unit-stop-proven", "stop-inv")).toBe("proven");
    const argv = (await readFile(state.argvLog, "utf8")).trimEnd().split("\n");
    expect(argv).toContain("cell-reap");
    expect(argv).toContain(`cell-exec-${createHash("sha256").update("stop-inv").digest("hex")}`);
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
    await state.backend.execUnit({
      leaseId: "unit-stop-unproven",
      execId: "unproven-inv",
      argv: ["tool"],
      cwd: ".",
      env: {},
      stdin: null,
      limits,
      signal: new AbortController().signal,
    });
    expect(
      await rejectionReason(state.backend.stopInvocation("unit-stop-unproven", "unproven-inv")),
    ).toContain("slot must be retired:");
    expect(
      await rejectionReason(state.backend.stopInvocation("unit-stop-unproven", "different-id")),
    ).toContain("slot must be retired:");
  } finally {
    await cleanup(state.root);
  }
});

// Kills: a cleanup script defect loses its exit code and stderr when the lease is retired.
test("retains cleanup script defect diagnostics", async () => {
  const state = await harness({ runCleanupScript: true });
  try {
    await state.backend.createUnit({ leaseId: "defect", kind: "terminal", limits, image });
    await state.backend.startUnit("defect");
    await state.backend.execUnit({
      leaseId: "defect",
      execId: "defect-id",
      argv: ["tool"],
      cwd: ".",
      env: {},
      stdin: null,
      limits,
      signal: new AbortController().signal,
    });
    await writeFile(join(state.root, "proc", "self", "stat"), "invalid\n");
    const error = await rejectionReason(state.backend.stopInvocation("defect", "defect-id"));
    expect(error).toContain("exit code 64");
    expect(error).toContain("invalid management process group");
    expect(error).toContain("slot must be retired:");
  } finally {
    await cleanup(state.root);
  }
});

// Kills: timed-out cleanup drops its stderr when reporting why the lease was retired.
test("retains cleanup stderr after timeout", async () => {
  const state = await harness({ slowStopInvocation: true });
  try {
    await state.backend.createUnit({ leaseId: "slow-diagnostic", kind: "terminal", limits, image });
    await state.backend.startUnit("slow-diagnostic");
    await state.backend.execUnit({
      leaseId: "slow-diagnostic",
      execId: "slow-id",
      argv: ["tool"],
      cwd: ".",
      env: {},
      stdin: null,
      limits,
      signal: new AbortController().signal,
    });
    const error = await rejectionReason(state.backend.stopInvocation("slow-diagnostic", "slow-id"));
    expect(error).toContain("slot must be retired:");
    expect(error).toContain("cleanup delayed");
  } finally {
    await cleanup(state.root);
  }
});
