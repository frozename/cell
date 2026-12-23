import { expect, test } from "bun:test";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { InvocationBoundary } from "#linux-invocation-boundary";
import { InvocationCgroup } from "#linux-invocation-cgroup";

type RunCommand = NonNullable<ConstructorParameters<typeof InvocationCgroup>[0]["run"]>;
type CommandRequest = Parameters<RunCommand>[0];
type CommandResult = Awaited<ReturnType<RunCommand>>;

const containerId = "a".repeat(64);
const group = `/user.slice/label$(false)/libpod-${containerId}.scope`;
const unitCgroup = { path: `/sys/fs/cgroup${group}`, containerId };
const leaf = { unitCgroup, leafName: "invoke-abc-123" };
const leafPath = `${unitCgroup.path}/${leaf.leafName}`;
const leafGroup = `${group}/${leaf.leafName}`;
const marker = "per-exec-marker";
const rootPid = 31;
const root = { pid: rootPid, startTime: "123" };
const placeArgs = { ...leaf, root };

function commandResult(code = 0): CommandResult {
  return {
    code,
    stdout: new Uint8Array(),
    stderr: new Uint8Array(),
    timedOut: false,
    outputLimitReached: false,
    streamsClosedByBound: false,
    cpuS: 0,
    peakRssKiB: 0,
  };
}

function fixture(): {
  boundary: InvocationCgroup;
  files: Map<string, string>;
  requests: CommandRequest[];
  onCommand: { run?: (request: CommandRequest) => CommandResult | Promise<CommandResult> };
  readErrors: Map<string, string>;
  reads: string[];
  advance: (ms: number) => void;
} {
  const files = new Map([["/proc/sys/kernel/yama/ptrace_scope", "1\n"]]);
  const requests: CommandRequest[] = [];
  const reads: string[] = [];
  const onCommand: { run?: (request: CommandRequest) => CommandResult | Promise<CommandResult> } =
    {};
  const readErrors = new Map<string, string>();
  const timers = new Map<() => void, number>();
  let now = 0;
  const boundary = new InvocationCgroup({
    base: (args): CommandRequest => ({
      argv: ["/podman", "--root", "/storage", "--runroot", "/run/storage", ...args],
      env: {},
    }),
    run: (request): Promise<CommandResult> => {
      requests.push(request);
      return Promise.resolve(onCommand.run?.(request) ?? commandResult());
    },
    readText: (path): Promise<string> => {
      reads.push(path);
      const value = files.get(path);
      const code = readErrors.get(path);
      return value === undefined || code !== undefined
        ? Promise.reject(Object.assign(new Error("cannot read file"), { code: code ?? "ENOENT" }))
        : Promise.resolve(value);
    },
    listProc: (): Promise<string[]> =>
      Promise.resolve([...new Set([...files.keys()].map((path) => path.split("/")[2] ?? ""))]),
    clock: {
      now: (): number => now,
      schedule: (ms, callback) => {
        timers.set(callback, now + ms);
        return (): void => {
          timers.delete(callback);
        };
      },
    },
  });
  const advance = (ms: number): void => {
    now += ms;
    for (const [callback, at] of [...timers]) {
      if (now < at || !timers.delete(callback)) continue;
      callback();
    }
  };
  return { boundary, files, requests, onCommand, readErrors, reads, advance };
}

function proc(files: Map<string, string>, pid: number, parent: number, cgroup = group): void {
  files.set(
    `/proc/${String(pid)}/stat`,
    `${String(pid)} (a tricky ) name) S ${String(parent)} ${"0 ".repeat(17)}123 0\n`,
  );
  files.set(`/proc/${String(pid)}/cgroup`, `0::${cgroup}\n`);
}

function conmon(files: Map<string, string>, pid: number, child: number, session: string): void {
  const pidFile = `/run/storage/overlay-containers/${containerId}/userdata/${session}/exec_pid`;
  files.set(
    `/proc/${String(pid)}/cmdline`,
    ["/usr/bin/conmon", "-u", session, "-p", pidFile, ""].join("\0"),
  );
  files.set(`/proc/${String(pid)}/status`, `NSpid:\t${String(pid)}\n`);
  files.set(`/proc/${String(pid)}/task/${String(pid)}/children`, `${String(child)} `);
  proc(files, child, pid);
  files.set(`/proc/${String(child)}/cmdline`, `/bin/sh\0${marker}\0`);
}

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
  expect(requests[0]?.argv.slice(-3)).toEqual([
    'printf "1\\n" > "$1/cgroup.kill"',
    "cell-cgroup",
    leafPath,
  ]);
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

// Kills: interpolating a cgroup path or PID into shell text or dropping Podman's storage flags.
test("unshare receives the path and PID only as positional arguments", async () => {
  const { boundary, files, requests, onCommand } = fixture();
  proc(files, rootPid, 1);
  onCommand.run = ({ argv }): CommandResult => {
    if (argv.at(-4) === String(rootPid)) proc(files, rootPid, 1, leafGroup);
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
  expect(argv?.slice(-6)).toEqual(["cell-cgroup", leafPath, String(rootPid), "123", "", group]);
  expect(await boundary.place({ ...placeArgs, leafName: "../outside" }).catch(String)).toMatch(
    /invalid .*leaf/,
  );
  expect(requests).toHaveLength(1);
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

async function runPlacementShell(
  script: string,
  mode: string,
): Promise<{ code: number; writes: string }> {
  const base = await mkdtemp(join(tmpdir(), "cell-placement-"));
  const unit = `${base}/sys/fs/cgroup${group}`;
  const procDir = `${base}/proc`;
  const files = new Map<string, string>();
  proc(files, rootPid, 1);
  proc(files, 32, rootPid);
  files.set(`/proc/31/task/31/children`, "32 33 ");
  try {
    await mkdir(unit, { recursive: true });
    for (const [path, value] of files) {
      const file = `${base}${path}`;
      await mkdir(dirname(file), { recursive: true });
      await writeFile(file, value);
    }
    const shell = `
      base=$1; mode=$2; shift 2
      printf() {
        if [ "$#" = 2 ] && [ "$1" = "%s" ]; then command printf "$@"; return; fi
        builtin_printf=$2
        command printf '%s\\n' "$builtin_printf" >> "$base/writes"
        if [ "$builtin_printf" = 31 ] && { [ "$mode" = reuse ] || [ "$mode" = moved ]; }; then
          command printf '31 (replacement) S 1 ${"0 ".repeat(17)}456 0\\n' > "$base/proc/31/stat"
        fi
        if [ "$builtin_printf" != 32 ] || [ "$mode" != stranded ]; then
          command printf '0::%s\\n' "$group_for_write" > "$base/proc/$builtin_printf/cgroup"
        fi
        command printf "$@"
        case "$mode:$builtin_printf" in
          reuse:31) group_for_write=$unit ;;
          moved:31) command printf "0::/elsewhere\n" > "$base/proc/31/cgroup" ;;
          vanished:31) /bin/rm -r -- "$base/proc/31" ;;
          exiting:31)
            command printf '32 (sleep) Z 31 ${"0 ".repeat(17)}123 0\\n' > "$base/proc/32/stat"
            command printf '0::/\\n' > "$base/proc/32/cgroup" ;;
          live-elsewhere:31) command printf '0::/\\n' > "$base/proc/32/cgroup"; mode=stranded ;;
          unreadable:31) command printf '0::/\\n' > "$base/proc/32/cgroup"; chmod 000 "$base/proc/32/stat"; mode=stranded ;;
        esac
      }
      group_for_write="$5/\${1##*/}"
      ${script.replaceAll("/proc/", `${procDir}/`).replaceAll("/sys/fs/cgroup", `${base}/sys/fs/cgroup`)}
    `;
    const child = Bun.spawn({
      cmd: [
        "/bin/sh",
        "-c",
        shell,
        "test-place",
        base,
        mode,
        `${unit}/${leaf.leafName}`,
        "31",
        "123",
        "",
        group,
      ],
      stderr: "ignore",
    });
    const code = await child.exited;
    return { code, writes: await Bun.file(`${base}/writes`).text() };
  } finally {
    await rm(base, { recursive: true, force: true });
  }
}

async function capturedPlacementScript(): Promise<string> {
  const { boundary, onCommand } = fixture();
  let script = "";
  onCommand.run = (request): CommandResult => {
    script = request.argv.at(-7) ?? "";
    return commandResult(1);
  };
  await boundary.place(placeArgs).catch(String);
  return script;
}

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

// Kills: accepting a live helper outside the leaf by mistaking it for an exited one.
test("the writer still refuses a live helper outside the leaf", async () => {
  const result = await runPlacementShell(await capturedPlacementScript(), "live-elsewhere");
  expect(result.code).not.toBe(0);
});

// Kills: treating a helper whose state cannot be read, but which still exists, as gone.
test("the writer refuses a helper whose state cannot be read", async () => {
  const result = await runPlacementShell(await capturedPlacementScript(), "unreadable");
  expect(result.code).not.toBe(0);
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

// Kills: a batch that skips leaves, fails without any, or reports a leftover as removed.
test.each([
  { leaves: ["invoke-a", "invoke-b"], busy: false, cleared: true },
  { leaves: [], busy: false, cleared: true },
  { leaves: ["invoke-a", "invoke-b"], busy: true, cleared: false },
])("the batch script reports exactly what it removed: %j", async ({ leaves, busy, cleared }) => {
  const { boundary, files, requests } = fixture();
  files.set(`${unitCgroup.path}/cgroup.events`, "populated 0\n");
  await boundary.removeStoppedUnit(unitCgroup, 1_000);
  const script = requests[0]?.argv.find((arg) => arg.includes("rmdir")) ?? "exit 99";
  const base = await mkdtemp(join(tmpdir(), "cell-batch-"));
  try {
    for (const leaf of leaves) await mkdir(join(base, leaf));
    if (busy) await writeFile(join(base, "invoke-b", "task"), "");
    const shell = Bun.spawn(["/bin/sh", "-c", script, "cell-cgroup", base], { stderr: "ignore" });
    expect((await shell.exited) === 0).toBe(cleared);
    expect(await readdir(base)).toEqual(busy ? ["invoke-b"] : []);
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
      },
    }));
    const events = `${unitCgroup.path}/cgroup.events`;
    if (state === "empty") files.set(events, "populated 0\n");
    await boundary.clearAfterReap(entries);
    expect(reads).toEqual([events]);
    if (state === "gone") expect(requests).toEqual([]);
    else {
      expect(requests).toHaveLength(1);
      expect(requests[0]?.argv.at(-1)).toBe(unitCgroup.path);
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
