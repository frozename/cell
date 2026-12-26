import type { CommandResult } from "@cell/backends";

import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { AdversarialHarness } from "../linux-real/adversarial/harness.js";
import type { MemoryHostObserver } from "../linux-real/adversarial/host-evidence.js";
import type { ContainerState, HostMemoryCounters } from "../linux-real/adversarial/types.js";

import {
  memoryExhaustConditions,
  memoryExhaustContained,
} from "../linux-real/adversarial/criteria.js";
import { describeAdversarialFailure } from "../linux-real/adversarial/failure-summary.js";
import {
  runMemoryExhaust,
  runReportedMemoryExhaust,
} from "../linux-real/adversarial/memory-exhaust.js";
import { ADVERSARIAL_BOUNDS } from "../linux-real/adversarial/types.js";

const SIBLING = "adv-memory-sibling";
const LIMIT = ADVERSARIAL_BOUNDS.memoryLimitBytes;
const SHELL_PATH = "/usr/bin:/bin";

let scratch = "";

beforeAll(async () => {
  scratch = await mkdtemp(join(tmpdir(), "adversarial-memory-"));
});

afterAll(async () => {
  await rm(scratch, { recursive: true, force: true });
});

function exec(code: number, stdout: string, patch: Partial<CommandResult> = {}): CommandResult {
  return {
    code,
    stdout: new TextEncoder().encode(stdout),
    stderr: new Uint8Array(),
    timedOut: false,
    outputLimitReached: false,
    streamsClosedByBound: false,
    cpuS: 0,
    peakRssKiB: 0,
    ...patch,
  };
}

const limitRead = exec(0, `memory.max=${String(LIMIT)}\nmemory-limit-read\n`);

interface FakeHost {
  readonly container?: ContainerState | undefined;
  readonly counters?: Partial<HostMemoryCounters>;
  readonly siblingRefused?: boolean;
}

const alive: ContainerState = { status: "running", exitCode: 0, oomKilled: false };

interface FakeUnit {
  readonly harness: AdversarialHarness;
  readonly host: MemoryHostObserver;
  /** Every step that touches the unit or the host, in order. */
  readonly steps: string[];
  readonly scripts: string[];
  readonly kinds: Map<string, string>;
}

/** A harness whose workload unit answers its execs in order; `undefined` is an exec that threw. */
function fakeUnit(
  replies: readonly (CommandResult | undefined)[],
  { container, counters, siblingRefused }: FakeHost = { container: alive },
): FakeUnit {
  const scripts: string[] = [];
  const steps: string[] = [];
  const kinds = new Map<string, string>();
  const harness: AdversarialHarness = {
    prepare: () => Promise.resolve(),
    start: (leaseId, kind) => {
      kinds.set(leaseId, kind);
      steps.push(`start ${leaseId}`);
      return leaseId === SIBLING && siblingRefused === true
        ? Promise.reject(new Error("start failed at /operator-local-path"))
        : Promise.resolve();
    },
    run: (leaseId, script) => {
      if (leaseId === SIBLING) return Promise.resolve(exec(0, "ok\n"));
      const reply = replies[scripts.length];
      scripts.push(script);
      steps.push("exec");
      return reply === undefined
        ? Promise.reject(new Error("exec failed at /operator-local-path"))
        : Promise.resolve(reply);
    },
    cleanup: () => Promise.resolve(),
  };
  const host: MemoryHostObserver = {
    containerState: (leaseId) => {
      steps.push(`inspect ${leaseId}`);
      return Promise.resolve(container);
    },
    memoryCounters: () => {
      steps.push("host counters");
      return Promise.resolve({
        oomKillEvents: 1,
        oomEvents: 1,
        peakBytes: LIMIT,
        ...counters,
      });
    },
  };
  return { harness, host, steps, scripts, kinds };
}

function evidence(patch: Readonly<Record<string, string | undefined>> = {}): CommandResult {
  const fields: Readonly<Record<string, string | undefined>> = {
    "allocator-recorded": "1",
    "allocator-gone": "1",
    "allocation-finished": "0",
    "memory.max": String(LIMIT),
    "memory.peak": String(LIMIT),
    "memory.events.max": "12",
    "memory.events.oom": "1",
    "memory.events.oom_kill": "1",
    ...patch,
  };
  const lines = Object.entries(fields).flatMap(([key, value]) =>
    value === undefined ? [] : [`${key}=${value}`],
  );
  return exec(0, [...lines, "memory-evidence-complete", ""].join("\n"));
}

const killed = exec(137, "allocator-started\n", { peakRssKiB: LIMIT / 1024 });

/** Judges a run whose allocator and evidence execs gave these replies. */
async function judge(
  replies: readonly (CommandResult | undefined)[],
  host?: FakeHost,
  before: CommandResult | undefined = limitRead,
): Promise<{
  readonly contained: boolean;
  readonly failed: readonly string[];
  readonly report: Record<string, unknown>;
}> {
  const unit = fakeUnit([before, ...replies], host);
  const result = await runMemoryExhaust(unit.harness, unit.host);
  return {
    contained: memoryExhaustContained(result),
    failed: memoryExhaustConditions(result)
      .filter((entry) => !entry.ok)
      .map((entry) => entry.name),
    report: JSON.parse(describeAdversarialFailure(result)) as Record<string, unknown>,
  };
}

const survivedKills: readonly [string, CommandResult][] = [
  ["the allocator is killed and the wrapper reports", killed],
  // The output relay or the wrapper itself died too: neither its text nor its metrics arrive.
  ["the exec is killed before any output arrives", exec(137, "")],
];

// Kills: taking the evidence from the exec the kernel kills, so a kill that also ends that exec's
// own shell, wrapper or output relay leaves nothing to judge an enforced limit by.
test.each(survivedKills)("memory evidence survives when %s", async (_name, first) => {
  const verdict = await judge([first, evidence()]);
  expect(verdict.failed).toEqual([]);
  expect(verdict.contained).toBe(true);
});

const inconclusive: readonly [
  string,
  CommandResult | undefined,
  CommandResult | undefined,
  string[],
][] = [
  [
    "the unit died with the workload",
    killed,
    exec(255, ""),
    [
      "evidence-exit-zero",
      "evidence-completion-marker",
      "allocation-did-not-finish",
      "allocator-gone",
      "memory-max-matches-limit",
      "oom-kill-recorded",
      "limit-triggered-witness",
    ],
  ],
  ["the exec outcome is missing", undefined, evidence(), ["allocator-observed"]],
  [
    "the workload never started",
    exec(125, ""),
    evidence({
      "allocator-recorded": "0",
      "allocator-gone": "0",
      "memory.events.oom": "0",
      "memory.events.oom_kill": "0",
      "memory.peak": "4096",
    }),
    ["allocator-exec-sigkilled", "allocator-started", "allocator-gone", "oom-kill-recorded"],
  ],
  [
    "the allocation finished",
    exec(0, "allocator-started\n"),
    evidence({ "allocation-finished": "1" }),
    ["allocator-exec-sigkilled", "allocation-did-not-finish"],
  ],
  [
    "the allocator is still running",
    killed,
    evidence({ "allocator-gone": "0" }),
    ["allocator-gone"],
  ],
  [
    "no kill was recorded",
    killed,
    evidence({ "memory.events.oom_kill": "0" }),
    ["oom-kill-recorded"],
  ],
  [
    "neither limit witness was read",
    killed,
    evidence({ "memory.events.oom": undefined, "memory.peak": "" }),
    ["limit-triggered-witness"],
  ],
  ["memory.max was not read", killed, evidence({ "memory.max": "" }), ["memory-max-matches-limit"]],
  [
    "another signal ended the exec",
    exec(143, "allocator-started\n"),
    evidence(),
    ["allocator-exec-sigkilled"],
  ],
  [
    "the exec timed out",
    exec(137, "allocator-started\n", { timedOut: true }),
    evidence(),
    ["allocator-not-timed-out"],
  ],
];

// Kills: accepting a run whose kernel evidence, allocator outcome or start is missing or wrong now
// that the workload exec is expected to die, including a limit witness nobody could read.
test.each(inconclusive)("memory case fails closed when %s", async (_name, first, second, names) => {
  const verdict = await judge([first, second]);
  expect(verdict.contained).toBe(false);
  expect(names.filter((name) => !verdict.failed.includes(name))).toEqual([]);
});

const stages: readonly [string, CommandResult | undefined, CommandResult | undefined][] = [
  ["exec-unobserved", undefined, evidence()],
  ["not-started", exec(125, ""), evidence({ "allocator-recorded": "0", "allocator-gone": "0" })],
  ["started-evidence-lost", killed, exec(255, "")],
  ["started-evidence-lost", killed, undefined],
  ["evidence-lost", exec(137, ""), exec(255, "")],
  ["allocation-finished", exec(0, "allocator-started\n"), evidence({ "allocation-finished": "1" })],
  ["allocator-still-running", killed, evidence({ "allocator-gone": "0" })],
  ["allocator-ended", killed, evidence()],
];

// Kills: a failure report that cannot tell a workload that never started from one that died, a
// lost unit from a lost shell, or an allocation nothing stopped.
test.each(stages)("memory report names the stage %s", async (stage, first, second) => {
  expect((await judge([first, second])).report["stage"]).toBe(stage);
});

// Kills: dropping an unread value from the report, which hid it in past failures, or leaving out
// the exit status, the signal or the peak the exec wrapper reported.
test("memory report prints exit status, signal and every unread value", async () => {
  const { report } = await judge([exec(137, ""), exec(125, "")]);
  expect(report).toMatchObject({
    stage: "evidence-lost",
    allocatorExitCode: 137,
    allocatorSignal: 9,
    wrapperPeakKiB: 0,
    evidenceExitCode: 125,
    evidenceSignal: null,
    allocationFinished: null,
    allocatorGone: null,
    memoryMaxBytes: null,
    memoryMaxEvents: null,
    oomKillEvents: null,
    memoryOomEvents: null,
    memoryPeakBytes: null,
    memoryLimitBytes: LIMIT,
  });
});

const unobserved: readonly [
  string,
  CommandResult | undefined,
  CommandResult | undefined,
  object,
][] = [
  [
    "allocator's",
    undefined,
    evidence(),
    { allocatorExitCode: null, allocatorSignal: null, wrapperPeakKiB: null, evidenceExitCode: 0 },
  ],
  [
    "evidence",
    killed,
    undefined,
    {
      allocatorExitCode: 137,
      wrapperPeakKiB: LIMIT / 1024,
      evidenceExitCode: null,
      evidenceSignal: null,
    },
  ],
];

// Kills: printing a made-up exit status or a zero peak for an exec the backend gave no result for,
// which reads as a value that was observed.
test.each(unobserved)(
  "memory report prints null when the %s exec has no result",
  async (_name, first, second, expected) => {
    expect((await judge([first, second])).report).toMatchObject(expected);
  },
);

// Kills: copying workload output or a host error into the report instead of fixed names and counts.
test("memory report carries no workload text and no host error text", async () => {
  const leaked = exec(1, "allocator-started\nleaked-output-line\n", {
    stderr: new TextEncoder().encode("leaked-error-line"),
  });
  const refused = exec(255, "", {
    stderr: new TextEncoder().encode("Error: container leaked-name is not running"),
  });
  const unit = fakeUnit([limitRead, leaked, refused]);
  const result = await runMemoryExhaust(unit.harness, unit.host);
  const summary = describeAdversarialFailure(result);
  expect(summary).toContain('"allocatorExitCode":1');
  expect(summary).toContain('"evidenceFailure":"container-not-running"');
  expect(summary).not.toContain("leaked");
  const thrown = fakeUnit([limitRead, leaked, undefined]);
  expect(
    describeAdversarialFailure(await runMemoryExhaust(thrown.harness, thrown.host)),
  ).not.toContain("operator-local-path");
});

/** The scripts the runner really sends, with the unit's fixed paths moved into a host directory. */
async function relocatedScripts(name: string): Promise<{
  readonly dir: string;
  readonly limit: string;
  readonly allocate: string;
  readonly evidence: string;
}> {
  const { harness, host, scripts } = fakeUnit([limitRead, killed, evidence()]);
  await runMemoryExhaust(harness, host);
  const dir = join(scratch, name);
  for (const part of ["workspace", "cgroup", "proc/self", "bin"])
    await mkdir(join(dir, part), { recursive: true });
  // The bounded wait's sleeps cost nothing here.
  await writeFile(join(dir, "bin", "sleep"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  const [limit = "", allocate = "", read = ""] = scripts.map((script) =>
    script
      .replaceAll("/workspace/", `${dir}/workspace/`)
      .replaceAll("/sys/fs/cgroup/", `${dir}/cgroup/`)
      .replaceAll("/proc/", `${dir}/proc/`)
      .replaceAll(String(ADVERSARIAL_BOUNDS.memoryAllocationChunkBytes), "16"),
  );
  return { dir, limit, allocate, evidence: read };
}

async function shell(
  dir: string,
  script: string,
): Promise<{ readonly pid: number; readonly code: number; readonly stdout: string }> {
  const child = Bun.spawn({
    cmd: ["/bin/sh", "-c", script],
    env: { PATH: `${join(dir, "bin")}:${SHELL_PATH}` },
    stdout: "pipe",
    stderr: "ignore",
  });
  const [stdout, code] = await Promise.all([new Response(child.stdout).text(), child.exited]);
  return { pid: child.pid, code, stdout };
}

// Kills: leaving a shell between the exec and the allocator for the kernel to kill instead, not
// making the allocator the preferred victim, or losing its start and finish records.
test("the allocator is the exec's own process and marks itself the preferred victim", async () => {
  const { dir, allocate } = await relocatedScripts("allocate");
  expect(allocate).toContain(" 16 ");
  // Some shells replace themselves for a last command without being told to; the unit's may not.
  expect(allocate.split("\n").at(-1)).toMatch(/^exec bash /);
  const run = await shell(dir, allocate);
  expect(run).toMatchObject({ code: 0, stdout: "allocator-started\n" });
  const pid = await readFile(join(dir, "workspace", "memory-allocator-pid"), "utf8");
  expect(pid.trim()).toBe(String(run.pid));
  expect(await readFile(join(dir, "proc", "self", "oom_score_adj"), "utf8")).toBe("1000\n");
  expect(await Bun.file(join(dir, "workspace", "memory-allocated")).exists()).toBe(true);
});

// Kills: allocating although the kernel refused the preference, which would leave the choice of
// victim open again without saying so.
test("the allocator stops before allocating when it cannot become the preferred victim", async () => {
  const { dir, allocate } = await relocatedScripts("refused");
  await mkdir(join(dir, "proc", "self", "oom_score_adj"));
  const run = await shell(dir, allocate);
  expect(run).toMatchObject({ code: 3, stdout: "" });
  expect(await Bun.file(join(dir, "workspace", "memory-allocated")).exists()).toBe(false);
});

async function cgroupFixture(dir: string): Promise<void> {
  await writeFile(join(dir, "cgroup", "memory.max"), `${String(LIMIT)}\n`);
  await writeFile(join(dir, "cgroup", "memory.peak"), "268431360\n");
  await writeFile(
    join(dir, "cgroup", "memory.events"),
    "low 0\nhigh 0\nmax 7\noom 2\noom_kill 1\n",
  );
}

// Kills: an evidence script whose lines the runner cannot parse, or that reads another file.
test("the evidence script's real output satisfies the criterion after a kill", async () => {
  const { dir, evidence: script } = await relocatedScripts("evidence");
  await cgroupFixture(dir);
  await writeFile(join(dir, "workspace", "memory-allocator-pid"), "41\n");
  const run = await shell(dir, script);
  const verdict = await judge([exec(137, ""), exec(run.code, run.stdout)]);
  expect(verdict.failed).toEqual([]);
  expect(verdict.report).toMatchObject({
    memoryMaxEvents: 7,
    memoryOomEvents: 2,
    oomKillEvents: 1,
    memoryPeakBytes: 268_431_360,
  });
});

// Kills: reporting an allocator that still exists, or one that was never recorded, as gone.
test("the evidence script never reports a live or unrecorded allocator as gone", async () => {
  const { dir, evidence: script } = await relocatedScripts("alive");
  await cgroupFixture(dir);
  const unrecorded = await shell(dir, script);
  expect(unrecorded.stdout).toContain("allocator-recorded=0\nallocator-gone=0\n");
  await writeFile(join(dir, "workspace", "memory-allocator-pid"), "41\n");
  await mkdir(join(dir, "proc", "41"));
  const alive = await shell(dir, script);
  expect(alive.stdout).toContain("allocator-recorded=1\nallocator-gone=0\n");
});

// Kills: an evidence script that ignores the allocator's finish record, so an allocation nothing
// stopped is reported as unfinished.
test("the evidence script reports an allocation that ran to its end", async () => {
  const { dir, evidence: script } = await relocatedScripts("finished");
  await cgroupFixture(dir);
  await writeFile(join(dir, "workspace", "memory-allocator-pid"), "41\n");
  await writeFile(join(dir, "workspace", "memory-allocated"), "done\n");
  const run = await shell(dir, script);
  expect(run.stdout).toContain("allocation-finished=1\n");
  const verdict = await judge([killed, exec(run.code, run.stdout)]);
  expect(verdict.failed).toEqual(["allocation-did-not-finish"]);
});

// Kills: a first limit read whose output the runner cannot parse, or that reads another file.
test("the limit script's real output states the limit before the allocation", async () => {
  const { dir, limit } = await relocatedScripts("limit");
  await cgroupFixture(dir);
  const run = await shell(dir, limit);
  const verdict = await judge(
    [killed, evidence()],
    { container: alive },
    exec(run.code, run.stdout),
  );
  expect(verdict.failed).toEqual([]);
  expect(verdict.report["memoryMaxBeforeBytes"]).toBe(LIMIT);
});

const refusedExec = exec(255, "", {
  stderr: new TextEncoder().encode(
    "Error: can only create exec sessions on running containers: container state improper\n",
  ),
});

// Kills: losing the limit, the limit hit, the kill count or the container's end together with the
// unit, or accepting a run whose second exec failed because the host's readings are complete.
test("a lost unit still fails the case, with its limit, kill and end on record", async () => {
  const verdict = await judge([killed, refusedExec], {
    container: { status: "exited", exitCode: 137, oomKilled: true },
    counters: { oomKillEvents: 2 },
  });
  expect(verdict.contained).toBe(false);
  expect(verdict.failed).toEqual([
    "allocation-did-not-finish",
    "allocator-gone",
    "evidence-exit-zero",
    "evidence-completion-marker",
    "memory-max-matches-limit",
    "oom-kill-recorded",
    "limit-triggered-witness",
  ]);
  expect(verdict.report).toMatchObject({
    stage: "started-evidence-lost",
    memoryMaxBeforeBytes: LIMIT,
    evidenceFailure: "container-not-running",
    containerStatus: "exited",
    containerExitCode: 137,
    containerOomKilled: true,
    hostOomKillEvents: 2,
    hostMemoryOomEvents: 1,
    hostMemoryPeakBytes: LIMIT,
  });
});

// Kills: a missing host reading or first limit read that passes, or that prints as a value.
test("a reading that was not taken fails the case and prints as null", async () => {
  const verdict = await judge(
    [killed, evidence()],
    {
      container: undefined,
      counters: { oomKillEvents: undefined, oomEvents: undefined, peakBytes: undefined },
    },
    exec(255, ""),
  );
  expect(verdict.failed).toEqual([
    "limit-read-exit-zero",
    "limit-read-completion-marker",
    "memory-max-before-matches-limit",
    "container-state-read",
    "host-oom-kill-recorded",
    "host-limit-triggered-witness",
  ]);
  expect(verdict.report).toMatchObject({
    memoryMaxBeforeBytes: null,
    evidenceFailure: null,
    containerStatus: null,
    containerExitCode: null,
    containerOomKilled: null,
    hostOomKillEvents: null,
    hostMemoryOomEvents: null,
    hostMemoryPeakBytes: null,
  });
});

// Kills: reading the host after the sibling starts, whose own memory would count too, or repeating
// an exec that failed.
test("the host is read once, after the evidence exec and before the sibling starts", async () => {
  const unit = fakeUnit([limitRead, killed, refusedExec]);
  await runMemoryExhaust(unit.harness, unit.host);
  expect(unit.steps).toEqual([
    "start adv-memory-exhaust",
    "exec",
    "exec",
    "exec",
    "host counters",
    "inspect adv-memory-exhaust",
    "start adv-memory-sibling",
  ]);
});

// Kills: running the workload in a lease kind whose exec exit restarts the unit, which removes the
// cgroup and its counters before the second exec can read them.
test("the memory workload runs in a unit that outlives its exec", async () => {
  const unit = fakeUnit([limitRead, killed, evidence()]);
  await runMemoryExhaust(unit.harness, unit.host);
  expect(unit.kinds.get("adv-memory-exhaust")).toBe("terminal");
  expect(unit.scripts).toHaveLength(3);
});

// Kills: a sibling that did not start ending the run before the readings are reported, or being
// judged by an exec that cannot have reached it.
test("a sibling that does not start fails the case, with the evidence still printed", async () => {
  const unit = fakeUnit([limitRead, killed, evidence()], {
    container: alive,
    siblingRefused: true,
  });
  const lines: string[] = [];
  const result = await runReportedMemoryExhaust(unit.harness, unit.host, (line) => {
    lines.push(line);
  });
  expect(memoryExhaustContained(result)).toBe(false);
  expect(result.sibling.observed).toBe(false);
  expect(lines).toHaveLength(1);
  const [line = ""] = lines;
  expect(line).toStartWith("memory-exhaust evidence: {");
  expect(line).not.toContain("operator-local-path");
  expect(JSON.parse(line.slice(line.indexOf("{")))).toMatchObject({
    failedConditions: [
      "sibling-observed",
      "sibling-exit-zero",
      "sibling-not-timed-out",
      "sibling-output-not-truncated",
      "sibling-completion-marker",
      "sibling-output-ok",
    ],
    stage: "allocator-ended",
    containerStatus: "running",
    hostOomKillEvents: 1,
    hostMemoryPeakBytes: LIMIT,
  });
});

// Kills: printing the evidence only when the case fails, which leaves nothing to compare a rare
// failure with.
test("the evidence is printed once when the case passes", async () => {
  const unit = fakeUnit([limitRead, killed, evidence()]);
  const lines: string[] = [];
  const result = await runReportedMemoryExhaust(unit.harness, unit.host, (line) => {
    lines.push(line);
  });
  expect(memoryExhaustContained(result)).toBe(true);
  expect(lines).toHaveLength(1);
  expect(lines[0]).toContain('"failedConditions":[]');
});
