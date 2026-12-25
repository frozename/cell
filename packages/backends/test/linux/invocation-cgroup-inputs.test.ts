import { expect, test } from "bun:test";

import {
  commandResult,
  conmon,
  conmonArgv,
  containerId,
  fixture,
  group,
  leaf,
  leafGroup,
  leafPath,
  marker,
  placeArgs,
  proc,
  rootPid,
  stat,
  unitCgroup,
} from "./invocation-cgroup-fixture.js";

const shortId = containerId.slice(0, 12);

// Kills: accepting an abbreviated container ID as the identity of a unit or an exec.
test("a short container ID names no unit and no exec", async () => {
  const { boundary, files } = fixture();
  files.set(`/proc/${String(rootPid)}/cgroup`, `0::/user.slice/libpod-${shortId}.scope\n`);
  conmon(files, 13, 40, "session-real");
  expect(await boundary.resolveUnitCgroup(rootPid, shortId).catch(String)).toMatch(
    /invalid unit cgroup/,
  );
  expect(await boundary.findExecRoot({ containerId: shortId, marker }).catch(String)).toMatch(
    /invalid exec identity/,
  );
});

// Kills: reading a record of another cgroup hierarchy as the unified cgroup.
test("a record of another hierarchy is not the unified cgroup", async () => {
  const { boundary, files } = fixture();
  files.set(`/proc/${String(rootPid)}/cgroup`, `1::${group}\n`);
  expect(await boundary.resolveUnitCgroup(rootPid, containerId).catch(String)).toMatch(
    /invalid process cgroup/,
  );
});

// Kills: resolving a unit from PID 0, a negative, fractional or out-of-range PID.
test("only a valid PID resolves a unit cgroup", async () => {
  const { boundary, files } = fixture();
  for (const pid of [0, -1, 1.5, 2_147_483_648]) {
    files.set(`/proc/${String(pid)}/cgroup`, `0::${group}\n`);
    expect(await boundary.resolveUnitCgroup(pid, containerId).catch(String)).toMatch(
      /invalid unit PID/,
    );
  }
});

// Kills: dropping the check that a unit cgroup path lies under the cgroup root.
test("a unit path outside the cgroup root is refused before any command", async () => {
  const { boundary, requests } = fixture();
  // Exactly as long as the cgroup root, so the rest of the path is a valid unit group.
  const outside = { ...unitCgroup, path: `/var/lib/cgrou${group}` };
  expect(await boundary.remove({ ...leaf, unitCgroup: outside }).catch(String)).toMatch(
    /invalid unit cgroup path/,
  );
  expect(requests).toEqual([]);
});

// Kills: placing an exec root whose PID or start time is not a canonical number, or a bad client PID.
test("placement refuses an invalid root identity or client PID before any command", async () => {
  const { boundary, requests } = fixture();
  for (const invalid of [
    { pid: 0, startTime: "123" },
    { pid: rootPid, startTime: "12a" },
  ])
    expect(await boundary.place({ ...placeArgs, root: invalid }).catch(String)).toMatch(
      /invalid exec root identity/,
    );
  expect(await boundary.place({ ...placeArgs, clientPid: 0 }).catch(String)).toMatch(
    /invalid exec client PID/,
  );
  expect(requests).toEqual([]);
});

// Kills: searching for an exec with an empty marker, or one that holds a NUL byte.
test("an exec is never searched for with an empty or NUL-bearing marker", async () => {
  const { boundary, files } = fixture();
  conmon(files, 13, rootPid, "session-real");
  for (const invalid of ["", `${marker}\0`])
    expect(await boundary.findExecRoot({ containerId, marker: invalid }).catch(String)).toMatch(
      /invalid exec identity/,
    );
});

// Kills: reading a padded PID such as 031 as a conmon child.
test("a conmon child PID must be written canonically", async () => {
  const { boundary, files } = fixture();
  conmon(files, 13, rootPid, "session-real");
  files.set("/proc/13/task/13/children", `0${String(rootPid)} `);
  expect(await boundary.findExecRoot({ containerId, marker }).catch(String)).toMatch(
    /invalid conmon child PID/,
  );
});

// Kills: accepting a monitor that is not conmon, repeats an option, or names another session's pid file.
test.each([
  ["a monitor that is not conmon", ["/usr/bin/not-conmon", ...conmonArgv("session-real").slice(1)]],
  [
    "a repeated session option",
    [
      ...conmonArgv("session-real").slice(0, 3),
      "-u",
      "session-x",
      ...conmonArgv("session-real").slice(3),
    ],
  ],
  ["another session's pid file", conmonArgv("session-real", { pidFileSession: "session-other" })],
])("%s is not an exec monitor", async (_name, argv) => {
  const { boundary, files } = fixture();
  conmon(files, 13, rootPid, "session-real", argv);
  expect(await boundary.findExecRoot({ containerId, marker })).toBeUndefined();
});

// Kills: taking a stat record whose PID field names another process.
test("a stat record must name the process it was read for", async () => {
  const { boundary, files } = fixture();
  conmon(files, 13, rootPid, "session-real");
  files.set(`/proc/${String(rootPid)}/stat`, stat(rootPid + 1, 13));
  expect(await boundary.findExecRoot({ containerId, marker }).catch(String)).toMatch(
    /invalid process stat/,
  );
});

// Kills: skipping a process record the service may not read anywhere but a monitor's command line.
test("an unreadable monitor status fails the search", async () => {
  const { boundary, files, readErrors } = fixture();
  conmon(files, 13, rootPid, "session-real");
  readErrors.set("/proc/13/status", "EACCES");
  expect(await boundary.findExecRoot({ containerId, marker }).catch(String)).toMatch(
    /cannot read file/,
  );
});

// Kills: dropping the reread of the monitor's command line before reading its children.
test("a monitor that changes container between the scan and the search is skipped", async () => {
  const { boundary, files, onRead } = fixture();
  conmon(files, 13, rootPid, "session-real");
  const other = "b".repeat(64);
  let cmdlineReads = 0;
  onRead.read = (path): void => {
    // The scan reads the command line first; change it before the search reads it again.
    if (path !== "/proc/13/cmdline" || (cmdlineReads += 1) !== 2) return;
    const argv = conmonArgv("session-real").map((arg) => arg.replace(containerId, other));
    files.set(path, [...argv, ""].join("\0"));
  };
  expect(await boundary.findExecRoot({ containerId, marker })).toBeUndefined();
});

// Kills: accepting a marked child that is no longer the monitor's child on the second read.
test("a marked child that left its monitor is not the exec root", async () => {
  const { boundary, files, onRead } = fixture();
  conmon(files, 13, rootPid, "session-real");
  // The child's stat is read once the children were listed and before they are listed again.
  onRead.read = (path): void => {
    if (path === `/proc/${String(rootPid)}/stat`) files.set("/proc/13/task/13/children", "");
  };
  expect(await boundary.findExecRoot({ containerId, marker })).toBeUndefined();
});

// Kills: accepting a placement whose root PID was reused by a process in the leaf.
test("placement fails when the root's start time changed", async () => {
  const { boundary, files, onCommand } = fixture();
  proc(files, rootPid, 1);
  onCommand.run = (): ReturnType<typeof commandResult> => {
    proc(files, rootPid, 1, leafGroup);
    files.set(`/proc/${String(rootPid)}/stat`, stat(rootPid, 1, "456"));
    return commandResult();
  };
  expect(await boundary.place(placeArgs).catch(String)).toMatch(/placement failed/);
});

// Kills: starting a cgroup command for a placement whose request was already cancelled.
test("a cancelled placement sends no command", async () => {
  const { boundary, files, requests } = fixture();
  proc(files, rootPid, 1);
  const cancelled = { ...placeArgs, signal: AbortSignal.abort() };
  expect(await boundary.place(cancelled).catch(String)).toMatch(/placement failed/);
  expect(requests).toEqual([]);
});

// Kills: accepting work that finished after its deadline because no timer fired in time.
test("placement verified after its deadline fails", async () => {
  const { boundary, files, onCommand, onRead, setNow } = fixture();
  proc(files, rootPid, 1);
  onCommand.run = (): ReturnType<typeof commandResult> => {
    proc(files, rootPid, 1, leafGroup);
    return commandResult();
  };
  onRead.read = (path): void => {
    if (path === `/proc/${String(rootPid)}/stat`) setNow(60);
  };
  expect(await boundary.place({ ...placeArgs, deadline: 50 }).catch(String)).toMatch(
    /placement failed/,
  );
});

// Kills: running a cgroup command whose deadline is exactly now.
test("a removal with no time left sends no command", async () => {
  const { boundary, requests } = fixture();
  expect(await boundary.remove(leaf, 0).catch(String)).toMatch(/could not remove/);
  expect(requests).toEqual([]);
});

// Kills: proving a stop without reading the host ptrace policy again after the leaf emptied.
test("a ptrace scope lowered during the kill leaves the stop unproven", async () => {
  const { boundary, files, onCommand } = fixture();
  files.set(`${leafPath}/cgroup.events`, "populated 0\n");
  onCommand.run = (): ReturnType<typeof commandResult> => {
    files.set("/proc/sys/kernel/yama/ptrace_scope", "0\n");
    return commandResult();
  };
  expect(await boundary.killAndProve({ leaf, deadline: 50 })).toBe("unproven");
});

// Kills: reading a repeated or missing populated field as an empty leaf.
test.each(["populated 0\npopulated 1\n", "frozen 0\n", "populated  0\n"])(
  "an ambiguous population record %j proves nothing",
  async (events) => {
    const { boundary, files } = fixture();
    files.set(`${leafPath}/cgroup.events`, events);
    expect(await boundary.killAndProve({ leaf, deadline: 50 })).toBe("unproven");
  },
);

// Kills: treating any failure to read a stopped unit's events as an absent unit.
test("a stopped unit whose events cannot be read is not cleared", async () => {
  const { boundary, files, readErrors } = fixture();
  const events = `${unitCgroup.path}/cgroup.events`;
  files.set(events, "populated 0\n");
  readErrors.set(events, "EIO");
  expect(await boundary.removeStoppedUnit(unitCgroup, 1_000).catch(String)).toMatch(
    /cannot read file/,
  );
});

// Kills: reading the leaf's CPU from anywhere but its own cpu.stat, or in another unit.
test("reads the leaf's CPU counter from its own cpu.stat", async () => {
  const { boundary, files, reads } = fixture();
  files.set(`${leafPath}/cpu.stat`, "usage_usec 1250000\nuser_usec 1000000\nsystem_usec 250000\n");
  expect(await boundary.cpuUsec(leaf, 50)).toBe(1_250_000);
  expect(reads).toEqual([`${leafPath}/cpu.stat`]);
});

// Kills: accepting a CPU record whose counter is missing, repeated, signed or not a safe integer.
test.each([
  ["a missing counter", "user_usec 1\nsystem_usec 1\n"],
  ["a repeated counter", "usage_usec 1\nusage_usec 2\n"],
  ["a signed counter", "usage_usec -1\n"],
  ["a fractional counter", "usage_usec 1.5\n"],
  ["an unsafe counter", "usage_usec 99999999999999999999\n"],
] as const)("a CPU record with %s is refused", async (_label, record) => {
  const { boundary, files } = fixture();
  files.set(`${leafPath}/cpu.stat`, record);
  expect(await boundary.cpuUsec(leaf, 50).catch(String)).toMatch(/invalid cgroup CPU record/);
});

// Kills: reading the leaf's memory peak from anywhere but its own memory.peak, or in another unit.
test("reads the leaf's memory peak from its own memory.peak", async () => {
  const { boundary, files, reads } = fixture();
  files.set(`${leafPath}/memory.peak`, "104857600\n");
  expect(await boundary.memoryPeakBytes(leaf, 50)).toBe(104_857_600);
  expect(reads).toEqual([`${leafPath}/memory.peak`]);
});

// Kills: calling a unit delegated when its leaves have no memory controller, or blaming a refused
// delegation on the kernel, or a kernel without memory.peak on the runtime.
test.each([
  ["cpu memory pids\n", "0\n", "delegated"],
  ["cpu pids\n", "0\n", "refused"],
  ["\n", "0\n", "refused"],
  ["\n", undefined, "no-peak"],
  [undefined, undefined, "no-peak"],
] as const)(
  "a unit with subtree control %j and memory.peak %j reads as %s",
  async (control, peak, expected) => {
    const { boundary, files } = fixture({ memoryPeak: true });
    if (control !== undefined) files.set(`${unitCgroup.path}/cgroup.subtree_control`, control);
    if (peak !== undefined) files.set(`${unitCgroup.path}/memory.peak`, peak);
    expect(await boundary.delegation(unitCgroup, 50)).toBe(expected);
  },
);

// Kills: reporting a peak for a leaf that has no memory.peak, as on a kernel before 5.19 or in a
// unit that could not be delegated, or accepting a record that is not one safe byte count.
test.each([
  ["no memory.peak", undefined, /cannot read file/],
  ["an empty record", "", /invalid cgroup memory record/],
  ["an unlimited record", "max\n", /invalid cgroup memory record/],
  ["a signed record", "-1\n", /invalid cgroup memory record/],
  ["two records", "1\n2\n", /invalid cgroup memory record/],
  ["an unsafe record", "99999999999999999999\n", /invalid cgroup memory record/],
] as const)("a leaf with %s has no memory reading", async (_label, record, reason) => {
  const { boundary, files } = fixture();
  if (record !== undefined) files.set(`${leafPath}/memory.peak`, record);
  expect(await boundary.memoryPeakBytes(leaf, 50).catch(String)).toMatch(reason);
});
