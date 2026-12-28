import { afterAll, beforeAll, expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type {
  ContainerState,
  ExecFailure,
  HostMemoryCounters,
} from "../linux-real/adversarial/types.js";

import {
  createMemoryHostObserver,
  evidenceSliceName,
  parseContainerState,
  userSliceCgroup,
  userSystemctl,
} from "../linux-real/adversarial/host-evidence.js";
import { classifyExecFailure } from "../linux-real/adversarial/output.js";
import { podman } from "../linux-real/backend-fixture.js";

let scratch = "";

beforeAll(async () => {
  scratch = await mkdtemp(join(tmpdir(), "adversarial-host-evidence-"));
});

afterAll(async () => {
  await rm(scratch, { recursive: true, force: true });
});

const states: readonly [string, ContainerState | undefined][] = [
  ["running 0 false\n", { status: "running", exitCode: 0, oomKilled: false }],
  ["exited 137 true\n", { status: "exited", exitCode: 137, oomKilled: true }],
  ["stopped -1 false\n", { status: "stopped", exitCode: -1, oomKilled: false }],
  ["", undefined],
  ["exited 137\n", undefined],
  ["exited 137 maybe\n", undefined],
  ["exited 99999999999999999999 true\n", undefined],
  ["host-name 0 false\n", undefined],
  ["invented 0 false\n", undefined],
  ["exited 137 true\nrunning 0 false\n", undefined],
];

// Kills: accepting a partial or unexpected inspection as a state that was read, or passing on a
// status word that is not one of the fixed names.
test.each(states)("container state is read only from a complete answer: %j", (output, expected) => {
  expect(parseContainerState(output)).toEqual(expected);
});

const failures: readonly [string, number, string, ExecFailure | undefined][] = [
  ["a clean exit", 0, "Error: ignored", undefined],
  [
    "a refused exec",
    255,
    "Error: can only create exec sessions on running containers: container state improper\n",
    "container-not-running",
  ],
  [
    "a runtime refusal",
    255,
    "Error: OCI runtime error: crun: the container `abc` is not running\n",
    "container-not-running",
  ],
  ["another Podman error", 125, "Error: no space for name-x\n", "other-exec-failure"],
  ["no text", 255, "", "unknown"],
  ["text of the script itself", 2, "sh: 1: Syntax error\n", "unknown"],
];

// Kills: a classification that copies the error, names a cause without its message, or labels an
// exec that ended cleanly.
test.each(failures)("an exec failure is named for %s", (_name, code, stderr, expected) => {
  expect(classifyExecFailure({ code, stderr: new TextEncoder().encode(stderr) })).toBe(expected);
});

// Kills: leaving an exec without a result out of the report as if it had succeeded.
test("an exec without a result is an unknown failure", () => {
  expect(classifyExecFailure(undefined)).toBe("unknown");
});

const unread: HostMemoryCounters = {
  oomKillEvents: undefined,
  oomEvents: undefined,
  peakBytes: undefined,
};

interface CounterCase {
  readonly files: Readonly<Record<string, string>>;
  readonly expected: HostMemoryCounters;
}

const counters: readonly [string, CounterCase][] = [
  ["the cgroup is gone", { files: {}, expected: unread }],
  [
    "every counter is present",
    {
      files: {
        "memory.events": "low 0\nhigh 0\nmax 9\noom 3\noom_kill 2\noom_group_kill 7\n",
        "memory.peak": "268435456\n",
      },
      expected: { oomKillEvents: 2, oomEvents: 3, peakBytes: 268_435_456 },
    },
  ],
  [
    "the kernel has no memory.peak",
    {
      files: { "memory.events": "oom 1\noom_kill 1\n" },
      expected: { oomKillEvents: 1, oomEvents: 1, peakBytes: undefined },
    },
  ],
  [
    "the values are malformed",
    {
      files: { "memory.events": "oom_kill -1\noom\n", "memory.peak": "max\n" },
      expected: unread,
    },
  ],
];

// Kills: reporting zero for a counter that could not be read, or reading a neighbouring counter
// whose name starts the same way.
test.each(counters)("host counters are exact when %s", async (name, { files, expected }) => {
  const cgroup = join(scratch, name.replaceAll(/[^a-z]/g, "-"));
  await mkdir(cgroup);
  for (const [file, content] of Object.entries(files)) await writeFile(join(cgroup, file), content);
  const host = createMemoryHostObserver({ cgroup, podman: () => Promise.resolve("") });
  expect(await host.memoryCounters()).toEqual(expected);
});

// Kills: inspecting another container than the lease's unit, or asking for more than the three
// fixed fields.
test("the container state is asked for by the unit's own name", async () => {
  const calls: (readonly string[])[] = [];
  const host = createMemoryHostObserver({
    cgroup: scratch,
    podman: (args) => {
      calls.push(args);
      return Promise.resolve("exited 137 true\n");
    },
  });
  expect(await host.containerState("adv-memory-exhaust")).toEqual({
    status: "exited",
    exitCode: 137,
    oomKilled: true,
  });
  expect(calls).toEqual([
    [
      "container",
      "inspect",
      "--format",
      "{{.State.Status}} {{.State.ExitCode}} {{.State.OOMKilled}}",
      "cell-adv-memory-exhaust",
    ],
  ]);
});

// Kills: letting a failed inspection throw, which would discard every reading already taken.
test("a failed inspection is a state that was not read", async () => {
  const host = createMemoryHostObserver({
    cgroup: scratch,
    podman: () => Promise.reject(new Error("failed at /operator-local-path")),
  });
  expect(await host.containerState("adv-memory-exhaust")).toBeUndefined();
});

// Kills: waiting for an inspection without a bound, or leaving its process behind once it is given
// up.
test("an inspection that never ends is a state that was not read", async () => {
  const signals: AbortSignal[] = [];
  const host = createMemoryHostObserver({
    cgroup: scratch,
    podman: (_args, signal) => {
      signals.push(signal);
      return new Promise<string>(() => undefined);
    },
    timeoutMs: 20,
  });
  expect(await host.containerState("adv-memory-exhaust")).toBeUndefined();
  expect(signals.map((signal) => signal.aborted)).toEqual([true]);
});

// Kills: a helper that drops the signal, or ends the command with one it can ignore, so an inspection
// that was given up runs on.
test("an aborted Podman command is killed even when it ignores a request to end", async () => {
  const podmanPath = join(scratch, "podman-hangs");
  const pidFile = join(scratch, "podman-hangs.pid");
  await writeFile(
    podmanPath,
    `#!/bin/sh\ntrap '' TERM INT HUP\necho $$ > '${pidFile}'\nexec /bin/sleep 60\n`,
  );
  await chmod(podmanPath, 0o755);
  const controller = new AbortController();
  const inspection = podman(["container", "inspect"], controller.signal, podmanPath).catch(
    (error: unknown) => error,
  );
  let pid = "";
  while (pid === "") {
    await Bun.sleep(10);
    pid = (await readFile(pidFile, "utf8").catch(() => "")).trim();
  }
  expect(await processExists(pid)).toBe(true);
  controller.abort();
  expect(await inspection).toEqual(new Error("Podman command failed (137): "));
  expect(await processExists(pid)).toBe(false);
});

// Kills: a slice shared between runs, whose counters would include an earlier kill, or a dash in
// its name, which systemd reads as a nested slice at another path.
test("every run gets its own top-level slice", () => {
  const names = [evidenceSliceName(), evidenceSliceName()];
  expect(new Set(names).size).toBe(2);
  for (const name of names) expect(name).toMatch(/^[a-z0-9_]+\.slice$/);
  const manager = `user@${String(1234)}.service`;
  expect(userSliceCgroup(1234, "a.slice")).toBe(
    `/sys/fs/cgroup/user.slice/user-1234.slice/${manager}/a.slice`,
  );
});

// Kills: addressing the system manager instead of the user's own, or ignoring a refusal to start
// the slice whose counters the case depends on.
test("the slice is driven through the user manager and a refusal is an error", async () => {
  const systemctl = join(scratch, "systemctl");
  const log = join(scratch, "systemctl.log");
  await writeFile(
    systemctl,
    `#!/bin/sh\necho "$* $XDG_RUNTIME_DIR" >> '${log}'\n[ "$2" != stop ]\n`,
  );
  await chmod(systemctl, 0o755);
  await userSystemctl("start", "a.slice", 1234, { systemctl });
  expect(await readFile(log, "utf8")).toBe("--user start a.slice /run/user/1234\n");
  let refusal: unknown;
  try {
    await userSystemctl("stop", "a.slice", 1234, { systemctl });
  } catch (error) {
    refusal = error;
  }
  expect(refusal).toEqual(new Error("evidence slice stop failed"));
});

async function processExists(pid: string): Promise<boolean> {
  const child = Bun.spawn({ cmd: ["/bin/ps", "-p", pid], stdout: "ignore", stderr: "ignore" });
  return (await child.exited) === 0;
}

// Kills: waiting for the user manager without a bound, reporting a slice whose start never ended as
// started, or leaving the abandoned command running.
test("a slice command that never ends is stopped and is an error", async () => {
  const systemctl = join(scratch, "systemctl-hangs");
  const pidFile = join(scratch, "systemctl-hangs.pid");
  await writeFile(systemctl, `#!/bin/sh\necho $$ > '${pidFile}'\nexec /bin/sleep 60\n`);
  await chmod(systemctl, 0o755);
  let refusal: unknown;
  try {
    await userSystemctl("start", "a.slice", 1234, { systemctl, timeoutMs: 2000 });
  } catch (error) {
    refusal = error;
  }
  expect(refusal).toEqual(new Error("evidence slice start failed"));
  const pid = (await readFile(pidFile, "utf8")).trim();
  while (await processExists(pid)) await Bun.sleep(20);
  expect(pid).toMatch(/^\d+$/);
});
