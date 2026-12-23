import { expect, test } from "bun:test";
import { readdir, readFile, rm, rmdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { type CommandResult, runPodmanProcess } from "#linux-backend";

import { cleanup, harness, image, limits, rejectionReason } from "./harness.js";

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
    expect((await readFile(state.argvLog, "utf8")).includes("cgroup.kill")).toBe(false);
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

// Kills: reusing a leaf across invocations or removing it at normal command exit.
test("normal completion preserves distinct leaves until targeted stop", async () => {
  const state = await harness();
  try {
    await state.backend.createUnit({ leaseId: "prefix", kind: "terminal", limits, image });
    await state.backend.startUnit("prefix");
    const leaves = join(state.root, "invocation-leaves");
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
    const names = (await readFile(state.argvLog, "utf8")).match(/^invoke-[\da-f-]+$/gm) ?? [];
    const [first, second] = names;
    expect((await readdir(leaves)).sort()).toEqual([...new Set(names)].sort());
    expect(first).not.toBe(second);
    expect(await state.backend.stopInvocation("prefix", "inv-1")).toBe("proven");
    expect(await readdir(leaves)).toEqual([second ?? "missing"]);
  } finally {
    await cleanup(state.root);
  }
});

// Kills: the fake Podman answering a gated workload exec as its df probe when an argument ends in
// "df" and the next starts with "-", which an exec env file name ending in "df" did at random.
test("a workload exec whose arguments resemble the df probe still runs behind its gate", async () => {
  const state = await harness();
  try {
    await state.backend.createUnit({ leaseId: "df-shaped", kind: "terminal", limits, image });
    await state.backend.startUnit("df-shaped");
    const execution = state.backend.execUnit({
      leaseId: "df-shaped",
      execId: "df-shaped",
      argv: ["tool", "pdf", "-q"],
      cwd: ".",
      env: {},
      stdin: null,
      limits,
      signal: new AbortController().signal,
    });
    expect(await rejectionReason(execution)).toBe("resolved");
    expect(new TextDecoder().decode((await execution).stdout)).toBe("ok");
  } finally {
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
    expect((await readFile(state.argvLog, "utf8")).includes("cgroup.kill")).toBe(false);
  } finally {
    await cleanup(state.root);
  }
});

// Kills: the public stop addresses the wrong marker or never runs the invocation cleanup script.
test("stopInvocation proves the stop for the addressed invocation", async () => {
  const state = await harness();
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
    expect(
      await rejectionReason(state.backend.execUnit(invocationArgs("unit-stop-proven", "stop-inv"))),
    ).toContain("duplicate exec id");
    const argv = (await readFile(state.argvLog, "utf8")).trimEnd().split("\n");
    expect(argv.some((arg) => arg.includes("cgroup.kill"))).toBe(true);
    expect(argv.some((arg) => arg.startsWith("/sys/fs/cgroup/") && arg.includes("/invoke-"))).toBe(
      true,
    );
  } finally {
    await cleanup(state.root);
  }
});

// Kills: failed targeted proof does not restart the unit or lets the lease serve after a failed restart.
test.each([false, true])(
  "recovers after failed targeted proof (stop failure: %s)",
  async (reapFailure) => {
    const state = await harness({ cleanupToolMissing: true, reapFailure });
    const leaseId = "unit-stop-unproven";
    const args = {
      leaseId,
      execId: "unproven-inv",
      argv: ["tool"] as const,
      cwd: ".",
      env: {},
      stdin: null,
      limits,
      signal: new AbortController().signal,
    };
    try {
      await state.backend.createUnit({ leaseId, kind: "terminal", limits, image });
      await state.backend.startUnit(leaseId);
      expect((await state.backend.execUnit(args)).code).toBe(0);
      const stop = state.backend.stopInvocation(leaseId, args.execId);
      if (reapFailure) {
        expect(await rejectionReason(stop)).toContain("slot must be retired:");
        expect(
          await rejectionReason(state.backend.execUnit({ ...args, execId: "next" })),
        ).toContain("slot must be retired:");
      } else {
        expect(await stop).toBe("proven");
        expect(await rejectionReason(state.backend.execUnit(args))).toContain("duplicate exec id");
      }
      const log = await readFile(state.argvLog, "utf8");
      expect(log).toContain("cgroup.kill");
      expect(log.match(/\nstop\n/g)).toHaveLength(1);
      expect(log.match(/\nstart\n/g)).toHaveLength(reapFailure ? 1 : 2);
    } finally {
      await cleanup(state.root);
    }
  },
);

// Kills: inferring a proven stop from the Podman client's exit without a verified root.
test("client exit before root discovery is unavailable and not proof of a stop", async () => {
  const state = await harness({ immediateExit: true });
  try {
    await state.backend.createUnit({ leaseId: "no-root", kind: "terminal", limits, image });
    await state.backend.startUnit("no-root");
    await writeFile(join(state.root, "exit-before-root"), "");
    expect(
      await rejectionReason(
        state.backend.execUnit({
          leaseId: "no-root",
          execId: "early-exit",
          argv: ["tool"],
          cwd: ".",
          env: {},
          stdin: null,
          limits,
          signal: new AbortController().signal,
        }),
      ),
    ).toContain("invocation placement unavailable");
    expect((await readFile(state.argvLog, "utf8")).match(/\nstop\n/g)).toHaveLength(1);
  } finally {
    await cleanup(state.root);
  }
});

// Kills: a placement command failure leaks a workload result or makes release require a leaf.
test("placement failure refuses execution and release accepts an already absent leaf", async () => {
  const state = await harness();
  try {
    await state.backend.createUnit({ leaseId: "place-fail", kind: "scratch", limits, image });
    await state.backend.startUnit("place-fail");
    await writeFile(join(state.root, "fail-placement"), "");
    expect(
      await rejectionReason(
        state.backend.execUnit({
          leaseId: "place-fail",
          execId: "placement",
          argv: ["tool"],
          cwd: ".",
          env: {},
          stdin: null,
          limits,
          signal: new AbortController().signal,
        }),
      ),
    ).toContain("invocation placement unavailable");
    expect((await readFile(state.argvLog, "utf8")).match(/\nstop\n/g)).toHaveLength(1);
    await state.backend.releaseUnit("place-fail");
  } finally {
    await cleanup(state.root);
  }
});

// Kills: whole-unit teardown leaves cgroups behind, loses IDs during reap, or keeps IDs after release.
test.each(["reap", "releaseUnit"] as const)(
  "%s clears leaves and only release frees launched IDs",
  async (method) => {
    const state = await harness();
    try {
      const leaseId = "clear-leaves";
      await state.backend.createUnit({ leaseId, kind: "terminal", limits, image });
      await state.backend.startUnit(leaseId);
      const args = {
        leaseId,
        argv: ["tool"] as const,
        cwd: ".",
        env: {},
        stdin: null,
        limits,
        signal: new AbortController().signal,
      };
      await state.backend.execUnit({ ...args, execId: "first" });
      await state.backend.execUnit({ ...args, execId: "second" });
      const leaves = join(state.root, "invocation-leaves");
      const [name] = await readdir(leaves);
      if (name === undefined) throw new Error("fixture did not create a leaf");
      await rm(join(leaves, name, "events"));
      await rm(join(leaves, name, "placed"));
      await rmdir(join(leaves, name));
      await state.backend[method](leaseId);
      expect(await readdir(leaves)).toEqual([]);
      if (method === "releaseUnit") {
        await rmdir(join(state.root, "workspaces", leaseId));
        await state.backend.createUnit({ leaseId, kind: "terminal", limits, image });
        await state.backend.startUnit(leaseId);
        expect((await state.backend.execUnit({ ...args, execId: "first" })).code).toBe(0);
      } else {
        expect(await state.backend.stopInvocation(leaseId, "first")).toBe("proven");
        expect(
          await rejectionReason(state.backend.execUnit({ ...args, execId: "first" })),
        ).toContain("duplicate exec id");
      }
    } finally {
      await cleanup(state.root);
    }
  },
);

// Kills: resolving the unit separately for each exec or retaining its lookup across a restart.
test("shares one unit lookup across a burst and refreshes it after a reap", async () => {
  const state = await harness();
  try {
    const leaseId = "lookup";
    await state.backend.createUnit({ leaseId, kind: "terminal", limits, image });
    await state.backend.startUnit(leaseId);
    const run = (execId: string): ReturnType<typeof state.backend.execUnit> =>
      state.backend.execUnit({
        leaseId,
        execId,
        argv: ["tool"],
        cwd: ".",
        env: {},
        stdin: null,
        limits,
        signal: new AbortController().signal,
      });
    const lookups = async (): Promise<number> =>
      (await readFile(state.argvLog, "utf8")).match(/^inspect$/gm)?.length ?? 0;
    await Promise.all([run("first"), run("second"), run("third")]);
    expect(await lookups()).toBe(1);
    await state.backend.reap(leaseId);
    await run("fresh");
    expect(await lookups()).toBe(2);
  } finally {
    await cleanup(state.root);
  }
});

// Kills: retaining empty leaves at result collection or evicting their launched IDs.
test("normal exit reclaims an empty leaf but reserves its exec id", async () => {
  const state = await harness();
  const leaseId = "empty-leaf";
  try {
    await state.backend.createUnit({ leaseId, kind: "scratch", limits, image });
    await state.backend.startUnit(leaseId);
    await writeFile(join(state.root, "empty-on-exit"), "");
    const args = invocationArgs(leaseId, "empty");
    expect((await state.backend.execUnit(args)).code).toBe(0);
    expect(await readdir(join(state.root, "invocation-leaves"))).toEqual([]);
    expect(await rejectionReason(state.backend.execUnit(args))).toContain("duplicate exec id");
    expect(await state.backend.stopInvocation(leaseId, args.execId)).toBe("proven");
    expect(await readFile(state.argvLog, "utf8")).not.toContain("\nstop\n");
  } finally {
    await cleanup(state.root);
  }
});

// Kills: not sweeping previously populated leaves whose background work has finished.
test("new invocation sweeps leaves left by completed background work", async () => {
  const state = await harness();
  const leaseId = "sweep-leaf";
  try {
    await state.backend.createUnit({ leaseId, kind: "terminal", limits, image });
    await state.backend.startUnit(leaseId);
    await state.backend.execUnit(invocationArgs(leaseId, "previous"));
    const leaves = join(state.root, "invocation-leaves");
    const [previous] = await readdir(leaves);
    if (previous === undefined) throw new Error("fixture did not create a leaf");
    await writeFile(join(leaves, previous, "events"), "populated 0\n");
    await state.backend.execUnit(invocationArgs(leaseId, "next"));
    for (let i = 0; i < 50 && (await readdir(leaves)).includes(previous); i++) await Bun.sleep(10);
    const remaining = await readdir(leaves);
    expect(remaining).not.toContain(previous);
    expect(remaining).toHaveLength(1);
  } finally {
    await cleanup(state.root);
  }
});

function invocationArgs(
  leaseId: string,
  execId: string,
): Parameters<Awaited<ReturnType<typeof harness>>["backend"]["execUnit"]>[0] {
  return {
    leaseId,
    execId,
    argv: ["tool"],
    cwd: ".",
    env: {},
    stdin: null,
    limits,
    signal: new AbortController().signal,
  };
}

// Kills: admitting registrations beyond the bookkeeping bound or keeping never-launched IDs.
test("bounds outstanding registrations without reserving cancelled IDs", async () => {
  const state = await harness();
  const leaseId = "bounded-ids";
  const abort = new AbortController();
  abort.abort();
  try {
    await state.backend.createUnit({ leaseId, kind: "terminal", limits, image });
    await state.backend.startUnit(leaseId);
    const attempts = Array.from({ length: 4096 }, (_, index) =>
      rejectionReason(
        state.backend.execUnit({
          ...invocationArgs(leaseId, `id-${String(index)}`),
          signal: abort.signal,
        }),
      ),
    );
    expect(
      await rejectionReason(state.backend.execUnit(invocationArgs(leaseId, "over-capacity"))),
    ).toContain("lease invocation limit reached");
    expect(new Set(await Promise.all(attempts))).toEqual(
      new Set(["Error: invocation cancelled before launch"]),
    );
    expect((await state.backend.execUnit(invocationArgs(leaseId, "id-0"))).code).toBe(0);
  } finally {
    await cleanup(state.root);
  }
});

// Kills: using the cached probe verdict to target a leaf after the host policy changes.
test("a previously supported lease uses whole-unit recovery if host ptrace policy changes", async () => {
  const state = await harness();
  const leaseId = "ptrace-recovery";
  try {
    expect((await state.backend.probe()).detail).toBe("rootless Podman with cgroup v2");
    await state.backend.createUnit({ leaseId, kind: "terminal", limits, image });
    await state.backend.startUnit(leaseId);
    await state.backend.execUnit(invocationArgs(leaseId, "before"));
    await writeFile(join(state.root, "ptrace-scope"), "0\n");
    await writeFile(state.argvLog, "");
    expect(await state.backend.stopInvocation(leaseId, "before")).toBe("proven");
    const log = await readFile(state.argvLog, "utf8");
    expect(log).not.toContain("cgroup.kill");
    expect(log).toContain("\nstop\n");
    expect(log).toContain("\nstart\n");
  } finally {
    await cleanup(state.root);
  }
});

// Kills: whole-unit cleanup that issues work, or waits, per retained leaf.
test("whole-unit cleanup clears every leaf with one command", async () => {
  let commands = 0;
  const state = await harness({
    internals: {
      run: async (request): Promise<CommandResult> => {
        if (request.argv.some((arg) => arg.includes("rmdir"))) commands += 1;
        return await runPodmanProcess(request);
      },
    },
  });
  const leaseId = "one-cleanup";
  try {
    await state.backend.createUnit({ leaseId, kind: "terminal", limits, image });
    await state.backend.startUnit(leaseId);
    await state.backend.execUnit(invocationArgs(leaseId, "first"));
    await state.backend.execUnit(invocationArgs(leaseId, "second"));
    await state.backend.releaseUnit(leaseId);
    expect(commands).toBe(1);
    expect(await readdir(join(state.root, "invocation-leaves"))).toEqual([]);
  } finally {
    await cleanup(state.root);
  }
});
