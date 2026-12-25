import { expect, test } from "bun:test";

import { EXEC_WRAPPER, SIGNALLABLE_EXEC_WRAPPER } from "#linux-exec-wrapper";

import {
  type CgroupFixture,
  conmon,
  conmonArgv,
  containerId,
  fixture,
  leaf,
  leafPath,
  marker,
  placeArgs,
  proc,
  root,
  rootPid,
  unitCgroup,
} from "./invocation-cgroup-fixture.js";

/** The most any one read may ask for, and the most a command line that names no monitor may cost. */
const MAX_BYTES = 16_384;
const NAME_BYTES = 4_096;
const LARGE = 1_048_576;
const monitorPid = 13;

function read(host: CgroupFixture, path: string): readonly CgroupFixture["sizes"][number][] {
  return host.sizes.filter((_size, index) => host.reads[index] === path);
}

function bytesRead(host: CgroupFixture): number {
  return host.sizes.reduce((total, { bytes }) => total + bytes, 0);
}

function find(host: CgroupFixture): Promise<unknown> {
  return host.boundary.findExecRoot({ containerId, marker }).catch(String);
}

/** The unit's exec monitor, run by the service, and the exec's root, run by the unit's user. */
function monitor(host: CgroupFixture, argv?: readonly string[]): void {
  conmon(host.files, monitorPid, rootPid, "session-real", argv);
  host.foreign.add(rootPid);
}

// Kills: reading any text of the search without a limit.
test("every read of a search for an exec root asks for a small fixed maximum", async () => {
  const host = fixture();
  monitor(host);
  expect(await find(host)).toEqual(root);
  const records = ["cmdline", "status", "task/13/children"].map((name) => `/proc/13/${name}`);
  for (const record of [...records, "/proc/31/stat"]) expect(host.reads).toContain(record);
  expect(host.sizes.filter(({ limit }) => !(limit > 0 && limit <= MAX_BYTES))).toEqual([]);
});

// Kills: reading the text of a process that runs as another user, in the scan or in the search.
test("a process of another user is dismissed without reading its text", async () => {
  const host = fixture();
  for (const pid of [40, 41]) {
    host.files.set(`/proc/${String(pid)}/cmdline`, "x".repeat(LARGE));
    host.foreign.add(pid);
  }
  // It names itself a monitor of the unit in every record the search would read.
  conmon(host.files, 42, 43, "session-spoof");
  for (const pid of [42, 43]) host.foreign.add(pid);
  expect(await find(host)).toBeUndefined();
  expect(host.reads).toEqual([]);
  monitor(host);
  expect(await find(host)).toEqual(root);
  expect(host.reads.filter((path) => /^\/proc\/4\d\//.test(path))).toEqual([]);
});

// Kills: trusting the scan's owner check when a listed PID has since passed to another process.
test("a monitor's owner is looked up again before its text is read again", async () => {
  const host = fixture();
  monitor(host);
  host.onRead.read = (path): void => {
    if (path === "/proc/13/cmdline") host.foreign.add(monitorPid);
  };
  expect(await find(host)).toBeUndefined();
  expect(host.reads).toEqual(["/proc/13/cmdline"]);
});

// Kills: reading more of a command line than its program name takes when that names no monitor.
test("a long command line that names no monitor costs one short read", async () => {
  const host = fixture();
  host.files.set("/proc/40/cmdline", `/usr/bin/tool\0${"x".repeat(LARGE)}\0`);
  // No NUL ends the name, so the name itself is longer than any path.
  host.files.set("/proc/41/cmdline", `${"/".repeat(LARGE)}conmon\0`);
  monitor(host);
  expect(await find(host)).toEqual(root);
  for (const pid of [40, 41])
    expect(read(host, `/proc/${String(pid)}/cmdline`)).toEqual([
      { limit: NAME_BYTES, bytes: NAME_BYTES },
    ]);
});

// Kills: refusing a monitor because its command line is longer than what is read of it.
test("a monitor is recognised by the start of a long command line", async () => {
  const host = fixture();
  const argv = [...conmonArgv("session-real"), "--exit-command-arg", "x".repeat(LARGE)];
  monitor(host, argv);
  expect(await find(host)).toEqual(root);
  expect(bytesRead(host)).toBeLessThan(5 * MAX_BYTES);
});

// Kills: stopping at the short read when a monitor's options come after long paths.
test("a monitor whose options follow long paths is recognised", async () => {
  const host = fixture();
  const [name = "", ...options] = conmonArgv("session-real");
  const argv = [name, "-r", `/${"r".repeat(4_000)}`, "-b", `/${"b".repeat(4_000)}`, ...options];
  monitor(host, argv);
  expect(await find(host)).toEqual(root);
});

// Kills: taking an argument that the limit cut short for a whole one.
test("an argument cut short by the limit identifies nothing", async () => {
  const host = fixture();
  const argv = conmonArgv("session-real");
  const start = [...argv.slice(0, 3), "-x"];
  const used = [...start, "", ...argv.slice(3)].join("\0").length;
  // The pid file's path ends at the limit, where the full argument goes on.
  const padding = "x".repeat(MAX_BYTES - used);
  const cut = [...start, padding, ...argv.slice(3, -1), `${argv.at(-1) ?? ""}-other`];
  monitor(host, cut);
  expect(await find(host)).toBeUndefined();
  expect(read(host, "/proc/13/cmdline").at(-1)).toEqual({ limit: MAX_BYTES, bytes: MAX_BYTES });
});

// Kills: reading a namespace record the limit cut after its first PID as a host process's.
test("a namespace record cut short by the limit does not identify a monitor", async () => {
  const host = fixture();
  monitor(host);
  const record = `NSpid:\t${String(monitorPid)}`;
  const padding = `Groups:\t${"1".repeat(MAX_BYTES - record.length - "Groups:\t\n".length)}\n`;
  host.files.set("/proc/13/status", `${padding}${record}\t2\n`);
  expect(await find(host)).toBeUndefined();
  expect(read(host, "/proc/13/status")).toEqual([{ limit: MAX_BYTES, bytes: MAX_BYTES }]);
});

// Kills: a limit too short for the wrapper script that precedes the marker, or reading the
// command that follows it.
test.each([
  ["the wrapper", EXEC_WRAPPER],
  ["the signallable wrapper", SIGNALLABLE_EXEC_WRAPPER],
])("the marker behind %s is found ahead of a long command", async (_name, wrapper) => {
  const host = fixture();
  monitor(host);
  const argv = ["/bin/sh", "-c", wrapper, "cell-exec", `cell-metrics-${"0".repeat(36)}`, marker];
  host.files.set("/proc/31/cmdline", [...argv, "x".repeat(LARGE), ""].join("\0"));
  expect(await find(host)).toEqual(root);
  expect(read(host, "/proc/31/cmdline")).toEqual([{ limit: MAX_BYTES, bytes: MAX_BYTES }]);
});

// Kills: failing the scan, and with it every search it serves, on one process that cannot be read.
test.each(["EACCES", "EIO", "EPERM", "ESRCH"])(
  "a process whose command line fails with %s does not end the scan",
  async (code) => {
    const host = fixture();
    host.files.set("/proc/9/cmdline", "");
    host.readErrors.set("/proc/9/cmdline", code);
    monitor(host);
    expect(await find(host)).toEqual(root);
  },
);

// Kills: failing the scan on a process whose owner cannot be looked up, or reading its text.
test("a process whose owner is unknown is skipped", async () => {
  const host = fixture();
  host.files.set("/proc/9/cmdline", "x");
  host.unowned.add(9);
  monitor(host);
  expect(await find(host)).toEqual(root);
  expect(host.reads).not.toContain("/proc/9/cmdline");
});

// Kills: letting the text a scan reads grow with the number of other users' processes.
test("other users' processes add no text to a scan, however many there are", async () => {
  const host = fixture();
  monitor(host);
  await find(host);
  const alone = bytesRead(host);
  for (let pid = 1_000; pid < 6_000; pid += 1) {
    host.files.set(`/proc/${String(pid)}/cmdline`, "x".repeat(100));
    host.foreign.add(pid);
  }
  expect(await find(host)).toEqual(root);
  expect(bytesRead(host)).toBe(2 * alone);
});

// Kills: letting the total text of one scan grow without a limit with the service's own processes.
test("a scan stops at a fixed total of text", async () => {
  const host = fixture();
  const text = "x".repeat(NAME_BYTES);
  for (let pid = 1_000; pid < 18_000; pid += 1)
    host.files.set(`/proc/${String(pid)}/cmdline`, text);
  expect(await find(host)).toMatch(/too much process text/);
  expect(bytesRead(host)).toBeLessThanOrEqual(67_108_864 + MAX_BYTES);
});

// Kills: reading a cgroup counter, a process record or the ptrace policy without a limit.
test("every record outside the search is read with the same maximum", async () => {
  const host = fixture();
  proc(host.files, rootPid, 1);
  host.files.set(`${leafPath}/cpu.stat`, "usage_usec 1\n");
  host.files.set(`${leafPath}/memory.peak`, "1\n");
  host.files.set(`${leafPath}/cgroup.events`, "populated 0\n");
  await host.boundary.resolveUnitCgroup(rootPid, containerId);
  await host.boundary.place(placeArgs).catch(String);
  await host.boundary.cpuUsec(leaf, 50);
  await host.boundary.memoryPeakBytes(leaf, 50);
  await host.boundary.delegation(unitCgroup, 50);
  await host.boundary.killAndProve({ leaf, deadline: 50 });
  await host.boundary.removeIfEmpty(leaf, 50);
  expect(new Set(host.reads).size).toBe(8);
  expect(host.sizes.filter(({ limit }) => limit !== MAX_BYTES)).toEqual([]);
});

// Kills: parsing a record that fills the limit as if it were whole.
test("a record that fills the limit is refused", async () => {
  const host = fixture();
  const row = "usage_usec 1\n";
  host.files.set(`${leafPath}/cpu.stat`, row + "x".repeat(LARGE));
  expect(await host.boundary.cpuUsec(leaf, 50).catch(String)).toMatch(/kernel record is too long/);
  host.files.set(`${leafPath}/cpu.stat`, row + "x".repeat(MAX_BYTES - row.length - 1));
  expect(await host.boundary.cpuUsec(leaf, 50)).toBe(1);
});
