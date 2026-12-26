import { expect, test } from "bun:test";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pid } from "node:process";

import { InvocationBoundary } from "#linux-invocation-boundary";

import {
  capturedPlacementScript,
  type CommandRequest,
  type CommandResult,
  commandResult,
  conmon,
  containerId,
  fixture,
  group,
  leaf,
  leafGroup,
  leafPath,
  marker,
  placeArgs,
  proc,
  root,
  rootPid,
  runPlacementShell,
  runPlacementShellWithStderr,
  unitCgroup,
} from "./invocation-cgroup-fixture.js";

// Kills: accepting a foreign, relative, noncanonical, or multi-line cgroup record.
test("resolves only a canonical unified cgroup for the full container ID", async () => {
  const { boundary, files } = fixture();
  proc(files, rootPid, 1);
  expect(await boundary.resolveUnitCgroup(rootPid, containerId)).toEqual(unitCgroup);
  for (const record of [
    `0::${group}\n0::${group}\n`,
    `0::${group}\n\n`,
    `1:cpu:${group}\n0::${group}\n`,
    `0::${group.slice(1)}\n`,
    `0::/../${group.slice(1)}\n`,
    `0::/${group}\n`,
    `0::${group}/.\n`,
    `0::${group.replace(containerId, containerId.slice(1))}\n`,
    `0::${group.replace(containerId, `b${containerId}`)}\n`,
  ]) {
    files.set(`/proc/${String(rootPid)}/cgroup`, record);
    expect(await boundary.resolveUnitCgroup(rootPid, containerId).catch(String)).toMatch(
      /invalid .*cgroup/,
    );
  }
});

// Kills: accepting the unit conmon, a container PID namespace, or a substring in a different argv field.
test("finds the marked direct child of a host exec conmon only", async () => {
  const { boundary, files } = fixture();
  conmon(files, 10, 20, containerId);
  conmon(files, 11, 21, "session-spoof");
  files.set("/proc/11/status", "NSpid:\t11\t2\n");
  conmon(files, 12, 22, "session-other");
  files.set("/proc/22/cmdline", `/bin/sh\0prefix-${marker}\0`);
  expect(await boundary.findExecRoot({ containerId, marker })).toBeUndefined();
  conmon(files, 13, rootPid, "session-real");
  expect(await boundary.findExecRoot({ containerId, marker })).toEqual(root);
});

// Kills: picking a matching root when more than one exec has the marker.
test("does not choose between two marked exec roots", async () => {
  const { boundary, files } = fixture();
  conmon(files, 10, 20, "session-a");
  conmon(files, 11, 21, "session-b");
  expect(await boundary.findExecRoot({ containerId, marker }).catch(String)).toMatch(/ambiguous/);
});

// Kills: reading or moving a gate helper that has already exited.
test("places only the root when a gate helper vanishes", async () => {
  const { boundary, files, onCommand, requests } = fixture();
  proc(files, rootPid, 1);
  proc(files, 32, rootPid);
  onCommand.run = (): CommandResult => {
    files.delete("/proc/32/cgroup");
    proc(files, rootPid, 1, leafGroup);
    return commandResult();
  };
  expect(await boundary.place(placeArgs).catch(String)).toEqual(leaf);
  expect(requests).toHaveLength(1);
});

// Kills: requiring a live root after a confirmed move.
test("accepts a root that exits immediately after a successful move", async () => {
  const { boundary, files, onCommand } = fixture();
  proc(files, rootPid, 1);
  onCommand.run = (): CommandResult => {
    files.delete(`/proc/${String(rootPid)}/stat`);
    files.delete(`/proc/${String(rootPid)}/cgroup`);
    return commandResult();
  };
  expect(await boundary.place(placeArgs).catch(String)).toEqual(leaf);
});

// Kills: treating command success as placement while a live root is still in the unit cgroup.
test("requires a live root to be in the leaf after the move", async () => {
  const { boundary, files } = fixture();
  proc(files, rootPid, 1);
  expect(await boundary.place(placeArgs).catch(String)).toMatch(/placement/);
});

// Kills: treating a timed-out placement write as settled before its runner exits.
test("fences an outstanding placement write even after its deadline", async () => {
  const { boundary, files, requests, onCommand, advance } = fixture();
  proc(files, rootPid, 1);
  const pending = Promise.withResolvers<CommandResult>();
  onCommand.run = (): Promise<CommandResult> => pending.promise;
  let settled = false;
  const placement = boundary
    .place({ ...placeArgs, deadline: 50 })
    .catch(String)
    .finally(() => {
      settled = true;
    });
  await Bun.sleep(0);
  advance(50);
  await Bun.sleep(0);
  expect(settled).toBe(false);
  pending.resolve(commandResult());
  expect(await placement).toMatch(/placement/);
  expect(requests).toHaveLength(1);
});

// Kills: reporting a populated leaf as empty or ignoring the cleanup deadline.
test("returns unproven at the deadline if the leaf stays populated", async () => {
  const { boundary, files, requests, advance } = fixture();
  files.set(`${leafPath}/cgroup.events`, "populated 1\nfrozen 0\n");
  const proof = boundary.killAndProve({ leaf, deadline: 50 });
  await Bun.sleep(0);
  advance(25);
  await Bun.sleep(0);
  advance(25);
  expect(await proof).toBe("unproven");
  expect(requests).toHaveLength(1);
  expect(requests[0]?.timeoutMs).toBe(50);
});

// Kills: treating an I/O error or a missing events file as an empty leaf.
test("cannot prove cleanup without a readable events record", async () => {
  const { boundary, files, requests, readErrors } = fixture();
  const path = `${leafPath}/cgroup.events`;
  expect(await boundary.killAndProve({ leaf, deadline: 50 })).toBe("unproven");
  files.set(path, "populated 0\n");
  readErrors.set(path, "EIO");
  expect(await boundary.killAndProve({ leaf, deadline: 50 })).toBe("unproven");
  expect(requests).toHaveLength(2);
});

// Kills: ignoring the populated field or using a write other than cgroup.kill.
test("proves cleanup after cgroup.events reports unpopulated", async () => {
  const { boundary, files, requests, advance } = fixture();
  files.set(`${leafPath}/cgroup.events`, "populated 1\nfrozen 0\n");
  const proof = boundary.killAndProve({ leaf, deadline: 100 });
  await Bun.sleep(0);
  files.set(`${leafPath}/cgroup.events`, "populated 0\nfrozen 0\n");
  advance(50);
  expect(await proof).toBe("proven");
  expect(requests[0]?.argv.at(-3)).toContain('printf "1\\n" > "$leaf/cgroup.kill"');
  expect(requests[0]?.argv.slice(-2)).toEqual(["cell-cgroup", leafPath]);
});

// Kills: treating a failed rmdir, including an absent leaf, as successful removal.
test("remove requires a successful rmdir", async () => {
  const { boundary, onCommand, requests } = fixture();
  onCommand.run = (): CommandResult => commandResult(1);
  expect(await boundary.remove(leaf).catch(String)).toMatch(/remove/);
  onCommand.run = (): CommandResult => commandResult();
  await boundary.remove(leaf);
  expect(requests).toHaveLength(2);
  expect(requests[0]?.argv.slice(-3)).toEqual(['rmdir -- "$1"', "cell-cgroup", leafPath]);
});

// Kills: interpolating a cgroup path or PID into shell text, dropping Podman's storage flags, or
// delegating the unit in a write that was not given the turn to.
test("unshare receives the path and PID only as positional arguments", async () => {
  const { boundary, files, requests, onCommand } = fixture({ memoryPeak: true });
  proc(files, rootPid, 1);
  onCommand.run = ({ argv }): CommandResult => {
    if (argv.at(-5) === String(rootPid)) proc(files, rootPid, 1, leafGroup);
    return commandResult();
  };
  await boundary.place(placeArgs);
  const prefix = [
    "/podman",
    "--root",
    "/storage",
    "--runroot",
    "/run/storage",
    "unshare",
    "--",
    "/bin/sh",
    "-c",
  ];
  expect(requests).toHaveLength(1);
  const argv = requests[0]?.argv;
  expect(argv?.slice(0, prefix.length)).toEqual(prefix);
  expect(argv?.[prefix.length]).not.toContain(leafPath);
  const positional = ["cell-cgroup", leafPath, String(rootPid), "123", "", group];
  expect(argv?.slice(-7)).toEqual([...positional, ""]);
  await boundary.place({ ...placeArgs, memory: "delegate" });
  expect(requests[1]?.argv.slice(-7)).toEqual([...positional, "delegate"]);
  expect(await boundary.place({ ...placeArgs, leafName: "../outside" }).catch(String)).toMatch(
    /invalid .*leaf/,
  );
  expect(requests).toHaveLength(2);
});

// Kills: delegating a unit's cgroup because the caller's write holds the turn, in a backend that
// did not opt in to the leaf's memory peak.
test("without the memory peak option no placement write is told to delegate", async () => {
  const { boundary, files, requests, onCommand } = fixture();
  proc(files, rootPid, 1);
  onCommand.run = ({ argv }): CommandResult => {
    if (argv.at(-5) === String(rootPid)) proc(files, rootPid, 1, leafGroup);
    return commandResult();
  };
  await boundary.place({ ...placeArgs, memory: "delegate" });
  expect(requests[0]?.argv.slice(-2)).toEqual([group, ""]);
});

// Kills: accepting a targeted proof without the current host ptrace policy.
test("requires a readable positive host ptrace scope before a targeted proof", async () => {
  const { boundary, files, requests, readErrors } = fixture();
  const yama = "/proc/sys/kernel/yama/ptrace_scope";
  files.set(`${leafPath}/cgroup.events`, "populated 0\n");
  files.set(yama, "1\n");
  expect(await boundary.killAndProve({ leaf, deadline: 50 })).toBe("proven");
  for (const value of ["0\n", "1.5\n", "1\n2\n", "-1\n"]) {
    files.set(yama, value);
    expect(await boundary.killAndProve({ leaf, deadline: 50 })).toBe("unproven");
  }
  readErrors.set(yama, "EACCES");
  expect(await boundary.killAndProve({ leaf, deadline: 50 })).toBe("unproven");
  files.delete(yama);
  readErrors.delete(yama);
  expect(await boundary.killAndProve({ leaf, deadline: 50 })).toBe("unproven");
  expect(requests).toHaveLength(1);
});

// Kills: settling placement based on a command result while its writer can still mutate the cgroup.
test.each(["success", "timeout", "rejection"] as const)(
  "fences the actual writer after %s",
  async (outcome) => {
    const { boundary, files, onCommand } = fixture();
    const writer = Promise.withResolvers<number>();
    onCommand.run = (request): Promise<CommandResult> => {
      request.trackExit?.(writer.promise, 42);
      if (outcome === "rejection") return Promise.reject(new Error("runner failed"));
      return Promise.resolve({ ...commandResult(), timedOut: outcome === "timeout" });
    };
    proc(files, rootPid, 1, leafGroup);
    let settled = false;
    const placement = boundary
      .place(placeArgs)
      .catch(String)
      .finally(() => {
        settled = true;
      });
    await Bun.sleep(0);
    expect(settled).toBe(false);
    writer.resolve(0);
    if (outcome === "success") expect(await placement).toEqual(leaf);
    else expect(await placement).toMatch(/placement/);
  },
);

// Kills: moving only the root, treating a vanished child as a failure, or accepting a stranded child.
test("the writer places and verifies current direct gate children", async () => {
  const script = await capturedPlacementScript();
  expect(await runPlacementShell(script, "normal")).toEqual({ code: 0, writes: "31\n32\n" });
  const stranded = await runPlacementShell(script, "stranded");
  // The child is retried once: it is listed both before and after the root moves.
  expect(stranded.writes).toBe("31\n32\n32\n");
  expect(stranded.code).not.toBe(0);
});

// Kills: a start-time mismatch after the write accepting placement without restoring the PID.
test("the writer restores a reused PID to the original cgroup", async () => {
  const result = await runPlacementShell(await capturedPlacementScript(), "reuse");
  expect(result.writes).toBe("31\n31\n");
  expect(result.code).not.toBe(0);
});

// Kills: writing a mismatched PID back without confirming that it is still in the leaf.
test("the writer leaves a mismatched PID alone outside the leaf", async () => {
  const result = await runPlacementShell(await capturedPlacementScript(), "moved");
  expect(result.writes).toBe("31\n");
  expect(result.code).not.toBe(0);
});

// Kills: failing placement because a helper exited, but was not yet reaped, while it was placed.
test("the writer treats an exited helper as gone", async () => {
  const result = await runPlacementShell(await capturedPlacementScript(), "exiting");
  expect(result).toEqual({ code: 0, writes: "31\n" });
});

// Kills: accepting a live helper outside the leaf by mistaking it for an exited one, or moving a
// helper into the leaf from outside the unit.
test("the writer still refuses a live helper outside the leaf", async () => {
  const result = await runPlacementShell(await capturedPlacementScript(), "live-elsewhere");
  expect(result.writes).toBe("31\n");
  expect(result.code).not.toBe(0);
});

// Kills: treating a helper whose state cannot be read, but which still exists, as gone.
test("the writer refuses a helper whose state cannot be read", async () => {
  const result = await runPlacementShell(await capturedPlacementScript(), "unreadable");
  expect(result.code).not.toBe(0);
});

// Kills: moving a root outside the unit, after its client exited, with another start time, or into
// a leaf that already existed.
test.each([
  ["a root outside the unit", { rootGroup: "/elsewhere" }],
  ["a client that has exited", { client: "2147483647" }],
  ["a root with another start time", { expected: "999" }],
  ["a leaf that already exists", { existingLeaf: true }],
] as const)("the writer moves nothing for %s", async (_name, options) => {
  const result = await runPlacementShell(await capturedPlacementScript(), "normal", options);
  expect(result.writes).toBe("");
  expect(result.code).not.toBe(0);
});

// Kills: treating a live client as exited.
test("the writer places while the client is alive", async () => {
  const result = await runPlacementShell(await capturedPlacementScript(), "normal", {
    client: String(pid),
  });
  expect(result).toEqual({ code: 0, writes: "31\n32\n" });
});

// Kills: going on after the root could not be written to the leaf.
test("the writer fails when the root cannot be moved", async () => {
  const result = await runPlacementShell(await capturedPlacementScript(), "unwritable", {
    children: "",
  });
  expect(result.code).not.toBe(0);
});

// Kills: passing over a live helper whose cgroup cannot be read instead of failing at it.
test("the writer stops at a live helper whose cgroup cannot be read", async () => {
  const result = await runPlacementShell(await capturedPlacementScript(), "cgroup-unreadable", {
    extraProcs: [33],
  });
  expect(result.writes).toBe("31\n");
  expect(result.code).not.toBe(0);
});

// Kills: going on after a live helper could not be moved, so that the later check reports a helper
// that is not in the leaf instead of the move that failed.
test("the writer stops at a live helper whose move fails and names the move", async () => {
  const script = await capturedPlacementScript();
  const result = await runPlacementShellWithStderr(script, "move-refused");
  expect(result.code).not.toBe(0);
  expect(result.writes).toBe("31\n32\n");
  expect(result.stderr).toEndWith("cell-cgroup: helper: move failed\n");
});

// Kills: losing track of a helper when the root exits right after its move.
test("the writer places a helper whose root has already exited", async () => {
  const result = await runPlacementShell(await capturedPlacementScript(), "vanished");
  expect(result).toEqual({ code: 0, writes: "31\n32\n" });
});

// Kills: clearing leaf records, or removing leaves, while the unit still reports live processes.
test("a unit that stays populated is never accepted as stopped", async () => {
  const { boundary, files, requests, advance } = fixture();
  files.set(`${unitCgroup.path}/cgroup.events`, "populated 1\n");
  const cleared = boundary.removeStoppedUnit(unitCgroup, 1_000).catch(String);
  await Bun.sleep(0);
  advance(1_000);
  expect(await cleared).toContain("deadline expired");
  expect(requests).toEqual([]);
});

// Kills: failing recovery because the last task was still exiting at the first read.
test("a stopped unit may drain shortly after the first read", async () => {
  const { boundary, files, requests, advance } = fixture();
  const events = `${unitCgroup.path}/cgroup.events`;
  files.set(events, "populated 1\n");
  const cleared = boundary.removeStoppedUnit(unitCgroup, 1_000);
  await Bun.sleep(0);
  files.set(events, "populated 0\n");
  advance(25);
  await cleared;
  expect(requests).toHaveLength(1);
});

// Kills: treating a removal that raced systemd as failed cleanup, or a real leftover as cleared.
test.each(["scope removed", "leaf left behind"] as const)(
  "a failed batch removal is rechecked: %s",
  async (outcome) => {
    const { boundary, files, onCommand, advance } = fixture();
    const events = `${unitCgroup.path}/cgroup.events`;
    files.set(events, "populated 0\n");
    onCommand.run = (): CommandResult => {
      if (outcome === "scope removed") files.delete(events);
      return commandResult(1);
    };
    const cleared = boundary.removeStoppedUnit(unitCgroup, 1_000).then(() => "cleared", String);
    await Bun.sleep(0);
    advance(outcome === "scope removed" ? 25 : 1_000);
    expect(await cleared).toContain(outcome === "scope removed" ? "cleared" : "deadline expired");
  },
);

// Kills: returning at the deadline while a removal could still act on a restarted unit.
test("a stopped unit is not released while its batch removal is running", async () => {
  const { boundary, files, onCommand, advance } = fixture();
  files.set(`${unitCgroup.path}/cgroup.events`, "populated 0\n");
  const exit = Promise.withResolvers<number>();
  onCommand.run = (request): CommandResult => {
    request.trackExit?.(exit.promise, 42);
    return { ...commandResult(1), timedOut: true };
  };
  let settled = false;
  const cleared = boundary.removeStoppedUnit(unitCgroup, 1_000).catch(String);
  void cleared.then(() => {
    settled = true;
  });
  await Bun.sleep(0);
  advance(1_000);
  await Bun.sleep(5);
  expect(settled).toBe(false);
  exit.resolve(137);
  expect(await cleared).toContain("deadline expired");
});

// Kills: a batch that skips leaves, fails without any, or reports a leftover as removed; one that
// leaves the unit's home behind; or one that leaves the memory controller enabled, so that the
// unit cgroup, if it outlives the stop, would refuse the processes of the unit's next start.
test.each([
  { leaves: ["invoke-a", "invoke-b"], home: true, busy: false, cleared: true },
  { leaves: [], home: false, busy: false, cleared: true },
  { leaves: [], home: true, busy: false, cleared: true },
  { leaves: ["invoke-a", "invoke-b"], home: true, busy: true, cleared: false },
])(
  "the batch script reports exactly what it removed: %j",
  async ({ leaves, home, busy, cleared }) => {
    const { boundary, files, requests } = fixture({ memoryPeak: true });
    files.set(`${unitCgroup.path}/cgroup.events`, "populated 0\n");
    await boundary.removeStoppedUnit(unitCgroup, 1_000);
    const script = requests[0]?.argv.find((arg) => arg.includes("rmdir")) ?? "exit 99";
    const base = await mkdtemp(join(tmpdir(), "cell-batch-"));
    try {
      for (const leaf of leaves) await mkdir(join(base, leaf));
      if (home) await mkdir(join(base, "cell-unit"));
      if (busy) await writeFile(join(base, "invoke-b", "task"), "");
      await writeFile(join(base, "cgroup.subtree_control"), "memory\n");
      const flag = requests[0]?.argv.at(-1) ?? "";
      const shell = Bun.spawn(["/bin/sh", "-c", script, "cell-cgroup", base, flag], {
        stderr: "ignore",
      });
      expect((await shell.exited) === 0).toBe(cleared);
      expect((await readdir(base)).sort()).toEqual(
        busy ? ["cgroup.subtree_control", "invoke-b"] : ["cgroup.subtree_control"],
      );
      expect(await Bun.file(join(base, "cgroup.subtree_control")).text()).toBe("-memory");
    } finally {
      await rm(base, { recursive: true });
    }
  },
);

// Kills: a batch that, without the memory peak option, writes the unit's controllers or removes
// anything but invocation leaves, which the backend never did before the option existed.
test.each([
  { leaves: ["invoke-a", "invoke-b"], left: ["cell-unit", "cgroup.subtree_control"] },
  { leaves: [], left: ["cell-unit", "cgroup.subtree_control"] },
])("without the memory peak option the batch script removes only leaves: %j", async (unit) => {
  const { boundary, files, requests } = fixture();
  files.set(`${unitCgroup.path}/cgroup.events`, "populated 0\n");
  await boundary.removeStoppedUnit(unitCgroup, 1_000);
  const argv = requests[0]?.argv ?? [];
  const script = argv.find((arg) => arg.includes("rmdir")) ?? "exit 99";
  const base = await mkdtemp(join(tmpdir(), "cell-batch-"));
  try {
    for (const leaf of unit.leaves) await mkdir(join(base, leaf));
    await mkdir(join(base, "cell-unit"));
    await writeFile(join(base, "cgroup.subtree_control"), "memory\n");
    const shell = Bun.spawn(["/bin/sh", "-c", script, "cell-cgroup", base, ""], {
      stderr: "ignore",
    });
    expect(await shell.exited).toBe(0);
    expect(argv.slice(-2)).toEqual([unitCgroup.path, ""]);
    expect((await readdir(base)).sort()).toEqual([...unit.left]);
    expect(await Bun.file(join(base, "cgroup.subtree_control")).text()).toBe("memory\n");
  } finally {
    await rm(base, { recursive: true });
  }
});

// Kills: checking cgroups per leaf after a whole-unit stop, or granting each removal a new budget.
test.each(["gone", "empty"] as const)(
  "clears 4,096 retained leaves for a %s unit with one proof",
  async (state) => {
    const { boundary: cgroups, files, reads, requests } = fixture();
    const boundary = new InvocationBoundary(
      {
        base: (argv): CommandRequest => ({ argv, env: {} }),
        run: (): Promise<CommandResult> => Promise.resolve(commandResult()),
      },
      cgroups,
    );
    const entries = Array.from({ length: 4_096 }, (_, i) => ({
      generation: Symbol(),
      kind: "terminal" as const,
      wasLaunched: true,
      state: "exited" as const,
      placement: {
        leafName: `invoke-${String(i)}`,
        verified: true,
        cancellation: new AbortController(),
        leaf: { unitCgroup, leafName: `invoke-${String(i)}` },
        unit: unitCgroup,
      },
    }));
    const events = `${unitCgroup.path}/cgroup.events`;
    if (state === "empty") files.set(events, "populated 0\n");
    await boundary.clearAfterReap(entries);
    expect(reads).toEqual([events]);
    if (state === "gone") expect(requests).toEqual([]);
    else {
      expect(requests).toHaveLength(1);
      expect(requests[0]?.argv.slice(-2)).toEqual([unitCgroup.path, ""]);
    }
  },
);

// Kills: treating a failed unshare as verified placement when a late write leaves an empty leaf.
test.each(["killed", "timed out"] as const)(
  "a late placement writer cannot prove targeted stop after unshare is %s",
  async (outcome) => {
    const { boundary: cgroups, files, onCommand, requests } = fixture();
    conmon(files, 13, rootPid, "session-real");
    const boundary = new InvocationBoundary(
      {
        base: (argv): CommandRequest => ({ argv, env: {} }),
        run: (): Promise<CommandResult> =>
          Promise.resolve({
            ...commandResult(),
            stdout: new TextEncoder().encode(`${containerId} ${String(rootPid)}`),
          }),
      },
      cgroups,
    );
    const dispatched = Promise.withResolvers<undefined>();
    const client = Promise.withResolvers<number>();
    onCommand.run = async (request): Promise<CommandResult> => {
      request.trackExit?.(client.promise, 42);
      dispatched.resolve(undefined);
      return { ...commandResult(await client.promise), timedOut: outcome === "timed out" };
    };
    const placement = { leafName: marker, verified: false, cancellation: new AbortController() };
    const placing = boundary
      .place({
        container: "unit",
        placement,
        clientPid: 41,
        clientExit: Promise.withResolvers<number>().promise,
        signal: new AbortController().signal,
        assertCurrent: (): void => undefined,
      })
      .catch(String);
    await dispatched.promise;
    client.resolve(outcome === "killed" ? 137 : 0);
    // Model the writer finishing after its client; the resulting state alone would pass proof.
    proc(files, rootPid, 1, `${group}/${marker}`);
    files.set(`${unitCgroup.path}/${marker}/cgroup.events`, "populated 0\n");
    expect(await placing).toContain("placement unavailable");
    expect(placement.verified).toBe(false);
    expect(await boundary.stop(placement).catch(String)).toContain("placement was not proven");
    expect(requests).toHaveLength(1);
  },
);

// Kills: letting the caller's abort or the stop's cancellation kill a placement write that has
// started, which leaves a moved root the targeted stop cannot prove.
test("a targeted stop waits for a started placement write instead of cancelling it", async () => {
  const { boundary: cgroups, files, onCommand, requests } = fixture();
  conmon(files, 13, rootPid, "session-real");
  const boundary = new InvocationBoundary(
    {
      base: (argv): CommandRequest => ({ argv, env: {} }),
      run: (): Promise<CommandResult> =>
        Promise.resolve({
          ...commandResult(),
          stdout: new TextEncoder().encode(`${containerId} ${String(rootPid)}`),
        }),
    },
    cgroups,
  );
  const dispatched = Promise.withResolvers<undefined>();
  const write = Promise.withResolvers<number>();
  onCommand.run = async (request): Promise<CommandResult> => {
    if (!request.argv.some((arg) => arg.includes("cgroup.procs"))) return commandResult();
    // Like the production runner, an abort signal kills the command.
    request.signal?.addEventListener("abort", () => {
      write.resolve(143);
    });
    request.trackExit?.(write.promise, 42);
    dispatched.resolve(undefined);
    return commandResult(await write.promise);
  };
  const abort = new AbortController();
  const placement = { leafName: marker, verified: false, cancellation: new AbortController() };
  const placing = boundary.place({
    container: "unit",
    placement,
    clientPid: 41,
    clientExit: Promise.withResolvers<number>().promise,
    signal: abort.signal,
    assertCurrent: (): void => undefined,
  });
  await dispatched.promise;
  // The root has moved, so the gated workload already runs while the write finishes.
  proc(files, rootPid, 1, `${group}/${marker}`);
  files.set(`${unitCgroup.path}/${marker}/cgroup.events`, "populated 0\n");
  abort.abort();
  const stopping = boundary.stop(placement).then(() => "stopped", String);
  write.resolve(0);
  expect(await placing.then(() => "placed", String)).toBe("placed");
  expect(await stopping).toBe("stopped");
  expect(
    requests.filter((request) => request.argv.some((arg) => arg.includes("cgroup.kill"))),
  ).toHaveLength(1);
});
