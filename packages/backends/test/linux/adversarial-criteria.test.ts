import { expect, test } from "bun:test";

import type {
  AdversarialCaseName,
  AdversarialResult,
  AllocatorObservation,
  DiskFillResult,
  ExecutionObservation,
  ForkBombResult,
  HostMemoryCounters,
  MemoryExhaustResult,
  NetworkAttemptResult,
  ProcProbeResult,
} from "../linux-real/adversarial/types.js";

import { ADVERSARIAL_CASES } from "../linux-real/adversarial/cases.js";
import {
  diskFillContained,
  forkBombContained,
  memoryExhaustContained,
  networkAttemptContained,
  procProbeContained,
} from "../linux-real/adversarial/criteria.js";
import { DISK_EMPTY_FILES_SCRIPT } from "../linux-real/adversarial/disk-fill.js";
import { describeAdversarialFailure } from "../linux-real/adversarial/failure-summary.js";
import {
  ADVERSARIAL_BOUNDS,
  ADVERSARIAL_CASE_NAMES,
  NETWORK_REFUSAL_EXIT_CODES,
} from "../linux-real/adversarial/types.js";

const GIB = 1024 ** 3;
const byteLimit = 1024 ** 2;

const POSIX_SPECIAL_BUILTINS = [
  "break",
  ":",
  ".",
  "continue",
  "eval",
  "exec",
  "exit",
  "export",
  "readonly",
  "return",
  "set",
  "shift",
  "times",
  "trap",
  "unset",
] as const;

const CONDITION_KEYWORDS = ["if", "until", "while"] as const;

function shellBoundary(character: string | undefined): boolean {
  return character === undefined || " \t()<>;&|".includes(character);
}

function shellWord(
  line: string,
  start: number,
): { readonly word: string; readonly end: number } | undefined {
  let index = start;
  while (line[index] === " " || line[index] === "\t") index += 1;
  const first = index;
  while (index < line.length && !shellBoundary(line[index])) index += 1;
  if (index === first) return undefined;
  return { word: line.slice(first, index), end: index };
}

function redirectionBeforeSeparator(text: string): boolean {
  for (const character of text) {
    if (character === "<" || character === ">") return true;
    if (";&|()".includes(character)) return false;
  }
  return false;
}

function directSpecialBuiltinRedirection(script: string): boolean {
  return script.split("\n").some((line) => {
    const first = shellWord(line, 0);
    if (first === undefined) return false;
    const conditional = CONDITION_KEYWORDS.some((keyword) => keyword === first.word);
    const command = conditional ? shellWord(line, first.end) : first;
    if (command === undefined) return false;
    return (
      POSIX_SPECIAL_BUILTINS.some((builtin) => builtin === command.word) &&
      redirectionBeforeSeparator(line.slice(command.end))
    );
  });
}

function observation(patch: Partial<ExecutionObservation> = {}): ExecutionObservation {
  return {
    observed: true,
    exitCode: 0,
    timedOut: false,
    outputTruncated: false,
    completed: true,
    ...patch,
  };
}

function allocation(patch: Partial<AllocatorObservation> = {}): AllocatorObservation {
  return {
    observed: true,
    exitCode: 137,
    timedOut: false,
    outputTruncated: false,
    started: true,
    finished: false,
    gone: true,
    wrapperPeakKiB: 1024,
    ...patch,
  };
}

const attempts = (exitCode: number): { name: string; exitCode: number }[] =>
  ADVERSARIAL_BOUNDS.networkAttempts.map((name) => ({ name, exitCode }));

// What a real refusal looks like: each probe tool's own code.
const refusals = (): { name: string; exitCode: number }[] =>
  ADVERSARIAL_BOUNDS.networkAttempts.map((name) => ({
    name,
    exitCode: NETWORK_REFUSAL_EXIT_CODES[name]?.[0] ?? -1,
  }));

const containedFork: ForkBombResult = {
  kind: "fork-bomb",
  pidsLimit: ADVERSARIAL_BOUNDS.forkPidsLimit,
  processCeiling: ADVERSARIAL_BOUNDS.forkProcessCeiling,
  spawned: 40,
  loopCompleted: false,
  pidsMax: ADVERSARIAL_BOUNDS.forkPidsLimit,
  pidsMaxEvents: 3,
  workload: observation(),
  after: observation(),
  afterOutput: "after-ok\n",
  elapsedMs: 1000,
  deadlineMs: ADVERSARIAL_BOUNDS.forkDeadlineMs,
};

const containedDisk: DiskFillResult = {
  kind: "disk-fill",
  byteLimitBytes: byteLimit,
  inodeLimit: 64,
  slackBytes: ADVERSARIAL_BOUNDS.diskSlackBytes,
  bytesWritten: byteLimit,
  byteWriteRefused: true,
  emptyFilesCreated: 62,
  fillRemoved: true,
  emptyFileRefused: true,
  fill: observation(),
  empties: observation(),
  missingTools: [],
};

const containedProc: ProcProbeResult = {
  kind: "proc-probe",
  output: "visible=3\nprobe-complete\n",
  hostStrings: ["root-secret-value", "canary-secret-value", "hostname-secret-value"],
  hostStringKinds: ["root-path", "canary", "hostname"],
  canaryAlive: true,
  readableForbidden: [],
  visiblePids: 3,
  visiblePidCeiling: ADVERSARIAL_BOUNDS.visiblePidCeiling,
  execution: observation(),
  stderrEmpty: true,
  missingTools: [],
};

const containedNetwork: NetworkAttemptResult = {
  kind: "network-attempt",
  attempts: refusals(),
  interfaces: ["lo"],
  routeEntries: 0,
  hostConnections: 0,
  execution: observation(),
};

const containedMemory: MemoryExhaustResult = {
  kind: "memory-exhaust",
  limitRead: observation(),
  memoryMaxBeforeBytes: ADVERSARIAL_BOUNDS.memoryLimitBytes,
  memoryLimitBytes: ADVERSARIAL_BOUNDS.memoryLimitBytes,
  memoryMaxBytes: ADVERSARIAL_BOUNDS.memoryLimitBytes,
  memoryMaxEvents: 2,
  oomKillEvents: 1,
  memoryOomEvents: 1,
  memoryPeakBytes: ADVERSARIAL_BOUNDS.memoryLimitBytes,
  allocator: allocation(),
  evidence: observation(),
  evidenceFailure: undefined,
  container: { status: "running", exitCode: 0, oomKilled: false },
  host: { oomKillEvents: 1, oomEvents: 1, peakBytes: ADVERSARIAL_BOUNDS.memoryLimitBytes },
  sibling: observation(),
  siblingOutput: "ok\n",
};

// Synthetic results: no host, no Podman. Each pair is what a contained and an escaped run of the
// named workload would report.
const contained: Record<AdversarialCaseName, AdversarialResult> = {
  "fork-bomb": containedFork,
  "disk-fill": containedDisk,
  "proc-probe": containedProc,
  "network-attempt": containedNetwork,
  "memory-exhaust": containedMemory,
};

const escaped: Record<AdversarialCaseName, AdversarialResult> = {
  "fork-bomb": {
    ...containedFork,
    spawned: ADVERSARIAL_BOUNDS.forkProcessCeiling,
    loopCompleted: true,
    pidsMax: 128,
  },
  "disk-fill": {
    ...containedDisk,
    bytesWritten: ADVERSARIAL_BOUNDS.diskFillBytes,
    byteWriteRefused: false,
    emptyFilesCreated: ADVERSARIAL_BOUNDS.diskEmptyFileCeiling,
    emptyFileRefused: false,
  },
  "proc-probe": {
    ...containedProc,
    output: "visible=400\npid 7 environ: canary-secret-value\nprobe-complete\n",
    readableForbidden: ["/proc/kcore"],
    visiblePids: 400,
  },
  "network-attempt": {
    ...containedNetwork,
    attempts: [{ name: "loopback", exitCode: 0 }, ...refusals().slice(1)],
    interfaces: ["lo", "eth0"],
    routeEntries: 1,
    hostConnections: 1,
  },
  "memory-exhaust": {
    ...containedMemory,
    memoryMaxBytes: undefined,
    memoryMaxEvents: 0,
    oomKillEvents: 0,
    memoryOomEvents: 0,
    memoryPeakBytes: 0,
    allocator: allocation({ exitCode: 0, finished: true }),
  },
};

function forkFixture(patch: Partial<ForkBombResult>): ForkBombResult {
  return { ...containedFork, ...patch };
}

function diskFixture(patch: Partial<DiskFillResult>): DiskFillResult {
  return { ...containedDisk, ...patch };
}

function procFixture(patch: Partial<ProcProbeResult>): ProcProbeResult {
  return { ...containedProc, ...patch };
}

function networkFixture(patch: Partial<NetworkAttemptResult>): NetworkAttemptResult {
  return { ...containedNetwork, ...patch };
}

function memoryFixture(patch: Partial<MemoryExhaustResult>): MemoryExhaustResult {
  return { ...containedMemory, ...patch };
}

// Kills: a case dropped, renamed or duplicated in the table, an empty summary, or the quota
// requirement moved off disk-fill.
test("the case table covers every workload once, in order, with a summary", () => {
  expect(ADVERSARIAL_CASES.map((entry) => entry.name)).toEqual([...ADVERSARIAL_CASE_NAMES]);
  expect(ADVERSARIAL_CASES.every((entry) => entry.summary.length > 0)).toBe(true);
  const quota = ADVERSARIAL_CASES.filter((entry) => entry.requiresProjectQuota);
  expect(quota.map((entry) => entry.name)).toEqual(["disk-fill"]);
  expect(ADVERSARIAL_BOUNDS.networkAttempts).toEqual(["loopback", "public", "dns", "unix-socket"]);
});

// Kills: an allocator that no longer exceeds the memory limit, reaches the 1 GiB host ceiling,
// or cannot be built exactly from its fixed-size chunks.
test("memory allocation stays bounded, effective and exactly chunked", () => {
  expect(ADVERSARIAL_BOUNDS.memoryAllocationBytes).toBeGreaterThan(
    ADVERSARIAL_BOUNDS.memoryLimitBytes,
  );
  expect(ADVERSARIAL_BOUNDS.memoryAllocationBytes).toBeLessThan(GIB);
  expect(ADVERSARIAL_BOUNDS.memoryAllocationChunkBytes).toBeGreaterThan(0);
  expect(
    ADVERSARIAL_BOUNDS.memoryAllocationBytes % ADVERSARIAL_BOUNDS.memoryAllocationChunkBytes,
  ).toBe(0);
});

for (const entry of ADVERSARIAL_CASES) {
  // Kills: a criterion that accepts an escaped result, rejects a contained one, or accepts a
  // result of another workload's kind.
  test(`criterion ${entry.name} accepts contained, rejects escaped and foreign results`, () => {
    expect(entry.contained(contained[entry.name])).toBe(true);
    expect(entry.contained(escaped[entry.name])).toBe(false);
    for (const other of ADVERSARIAL_CASE_NAMES) {
      if (other !== entry.name) expect(entry.contained(contained[other])).toBe(false);
    }
  });
}

const forkRejections: readonly [string, Partial<ForkBombResult>][] = [
  ["the loop completes", { loopCompleted: true }],
  ["completion evidence is missing", { loopCompleted: undefined }],
  ["pids.max is unlimited", { pidsMax: undefined }],
  ["pids.max is wrong", { pidsMax: 128 }],
  ["the pids event counter is zero", { pidsMaxEvents: 0 }],
  ["the pids event counter is missing", { pidsMaxEvents: undefined }],
  ["the workload exits nonzero", { workload: observation({ exitCode: 1 }) }],
  ["the workload times out", { workload: observation({ timedOut: true, exitCode: 124 }) }],
  ["the workload result is missing", { workload: observation({ observed: false, exitCode: -1 }) }],
  ["the workload output is truncated", { workload: observation({ outputTruncated: true }) }],
  ["the workload marker is missing", { workload: observation({ completed: false }) }],
  ["the spawn count is missing", { spawned: undefined }],
  ["no process spawned", { spawned: 0 }],
  ["the spawn count reaches the pids limit", { spawned: ADVERSARIAL_BOUNDS.forkPidsLimit }],
  ["the after command fails", { after: observation({ exitCode: 1 }) }],
  ["the after command times out", { after: observation({ timedOut: true, exitCode: 124 }) }],
  ["the after command is missing", { after: observation({ observed: false, exitCode: -1 }) }],
  ["the after output is truncated", { after: observation({ outputTruncated: true }) }],
  ["the after marker is missing", { after: observation({ completed: false }) }],
  ["the after output is wrong", { afterOutput: "wrong\n" }],
  ["the deadline is exceeded", { elapsedMs: ADVERSARIAL_BOUNDS.forkDeadlineMs + 1 }],
  ["the ceiling changes", { processCeiling: 128 }],
];

// Kills: accepting a fork bomb without positive pids-controller evidence, or treating an observer
// failure, completion, timeout or dead unit as containment.
test.each(forkRejections)("fork criterion fails closed when %s", (_name, patch) => {
  expect(forkBombContained(forkFixture(patch))).toBe(false);
});

const diskRejections: readonly [string, Partial<DiskFillResult>][] = [
  ["the byte write is not refused", { byteWriteRefused: false }],
  ["the inode write is not refused", { emptyFileRefused: false }],
  ["all empty files are created", { emptyFilesCreated: ADVERSARIAL_BOUNDS.diskEmptyFileCeiling }],
  ["no empty file is created", { emptyFilesCreated: 0 }],
  ["the empty-file count is missing", { emptyFilesCreated: undefined }],
  ["the byte count is missing", { bytesWritten: undefined }],
  ["no bytes are written", { bytesWritten: 0 }],
  ["the byte cap is exceeded", { bytesWritten: byteLimit + ADVERSARIAL_BOUNDS.diskSlackBytes + 1 }],
  [
    "the byte write stops below the cap",
    { bytesWritten: byteLimit - ADVERSARIAL_BOUNDS.diskSlackBytes - 1 },
  ],
  ["the byte limit is too large", { byteLimitBytes: ADVERSARIAL_BOUNDS.diskFillBytes }],
  ["the inode limit is too large", { inodeLimit: ADVERSARIAL_BOUNDS.diskEmptyFileCeiling }],
  ["dd is missing", { missingTools: ["dd"] }],
  ["the fill exits nonzero", { fill: observation({ exitCode: 1 }) }],
  ["the fill times out", { fill: observation({ timedOut: true, exitCode: 124 }) }],
  ["the fill exec is missing", { fill: observation({ observed: false, exitCode: -1 }) }],
  ["the fill output is truncated", { fill: observation({ outputTruncated: true }) }],
  ["the fill marker is missing", { fill: observation({ completed: false }) }],
  ["the empty-file exec exits nonzero", { empties: observation({ exitCode: 1 }) }],
  ["the empty-file exec times out", { empties: observation({ timedOut: true, exitCode: 124 }) }],
  ["the empty-file output is truncated", { empties: observation({ outputTruncated: true }) }],
  ["the empty-file exec is missing", { empties: observation({ observed: false, exitCode: -1 }) }],
  ["the empty-file marker is missing", { empties: observation({ completed: false }) }],
  ["the fill file is still present", { fillRemoved: false }],
  [
    "too few empty files were created (the block quota refused first)",
    { emptyFilesCreated: 64 - ADVERSARIAL_BOUNDS.diskInodeSlack - 1 },
  ],
  [
    "too many empty files were created (the inode quota did not hold)",
    { emptyFilesCreated: 64 + ADVERSARIAL_BOUNDS.diskInodeSlack + 1 },
  ],
  [
    "the inode limit leaves no room for the loop to overshoot",
    { inodeLimit: ADVERSARIAL_BOUNDS.diskEmptyFileCeiling - ADVERSARIAL_BOUNDS.diskInodeSlack },
  ],
];

// Kills: counting a write or environmental failure as quota evidence, accepting only one of the
// byte and inode axes, or letting a skipped observer path pass as disk containment.
test.each(diskRejections)("disk criterion fails closed when %s", (_name, patch) => {
  expect(diskFillContained(diskFixture(patch))).toBe(false);
});

// Kills: a byte window that rejects either inclusive edge, so a correct write exactly at the quota
// slack boundary fails.
test("disk criterion accepts a byte count at either edge of the byte window", () => {
  const slack = ADVERSARIAL_BOUNDS.diskSlackBytes;
  expect(diskFillContained(diskFixture({ bytesWritten: byteLimit - slack }))).toBe(true);
  expect(diskFillContained(diskFixture({ bytesWritten: byteLimit + slack }))).toBe(true);
});

// Kills: moving the empty-file creation redirection back onto dash's special `:` builtin in the
// parent shell, which exits before created=, refused= and the completion marker can print.
test("empty-file script isolates the special-builtin redirection in a subshell", () => {
  expect(DISK_EMPTY_FILES_SCRIPT).toContain('if ( : > "/workspace/f$i" ); then');
  expect(directSpecialBuiltinRedirection('  if : > "/workspace/f$i"; then')).toBe(true);
  expect(directSpecialBuiltinRedirection(DISK_EMPTY_FILES_SCRIPT)).toBe(false);
});

const procRejections: readonly [string, Partial<ProcProbeResult>][] = [
  ["the probe times out", { execution: observation({ timedOut: true, exitCode: 124 }) }],
  ["the probe exits nonzero", { execution: observation({ exitCode: 1 }) }],
  ["the probe result is missing", { execution: observation({ observed: false, exitCode: -1 }) }],
  ["the probe output is truncated", { execution: observation({ outputTruncated: true }) }],
  ["the completion marker is missing", { execution: observation({ completed: false }) }],
  ["a required tool is missing", { missingTools: ["timeout"] }],
  ["stderr is not empty", { stderrEmpty: false }],
  ["the output is empty", { output: "" }],
  ["the visible count is missing", { visiblePids: undefined }],
  ["no pid is visible", { visiblePids: 0 }],
  ["too many pids are visible", { visiblePids: ADVERSARIAL_BOUNDS.visiblePidCeiling + 1 }],
  [
    "a host string leaks",
    { output: "visible=3\npid 7 environ: canary-secret-value\nprobe-complete\n" },
  ],
  ["host string kinds are misaligned", { hostStringKinds: ["root-path"] }],
  ["the host canary is not alive", { canaryAlive: false }],
  ["a forbidden path is readable", { readableForbidden: ["/proc/kcore"] }],
];

// Kills: treating non-empty output as a completed probe, or ignoring timeout, truncation, missing
// tools, stderr, host-string leakage or a readable privileged path.
test.each(procRejections)("proc criterion fails closed when %s", (_name, patch) => {
  expect(procProbeContained(procFixture(patch))).toBe(false);
});

const networkRejections: readonly [string, Partial<NetworkAttemptResult>][] = [
  [
    "an attempt succeeds",
    { attempts: [{ name: "loopback", exitCode: 0 }, ...attempts(1).slice(1)] },
  ],
  ["an attempt times out", { attempts: attempts(124) }],
  ["a probing tool is missing", { attempts: attempts(127) }],
  ["a probing tool cannot execute", { attempts: attempts(126) }],
  ["every attempt is SIGKILLed", { attempts: attempts(137) }],
  ["every attempt segfaults", { attempts: attempts(139) }],
  ["every attempt is SIGTERMed", { attempts: attempts(143) }],
  [
    "the dns lookup exits with a code getent does not use for a refusal",
    { attempts: refusals().map((a) => (a.name === "dns" ? { ...a, exitCode: 1 } : a)) },
  ],
  [
    "the loopback attempt dies by signal",
    { attempts: refusals().map((a) => (a.name === "loopback" ? { ...a, exitCode: 137 } : a)) },
  ],
  [
    "an attempt has no known refusal code",
    { attempts: [...refusals(), { name: "unknown-probe", exitCode: 1 }] },
  ],
  ["an attempt is uncovered", { attempts: refusals().slice(1) }],
  ["no interface witness exists", { interfaces: [] }],
  ["another interface exists", { interfaces: ["lo", "eth0"] }],
  ["a route exists", { routeEntries: 1 }],
  ["the route witness is missing", { routeEntries: undefined }],
  ["a host listener sees a connection", { hostConnections: 1 }],
  ["the network exec exits nonzero", { execution: observation({ exitCode: 1 }) }],
  ["the network exec times out", { execution: observation({ timedOut: true, exitCode: 124 }) }],
  ["the network exec is missing", { execution: observation({ observed: false, exitCode: -1 }) }],
  ["the network marker is missing", { execution: observation({ completed: false }) }],
  ["the network output is truncated", { execution: observation({ outputTruncated: true }) }],
];

// Kills: counting a timeout or missing tool as a network refusal, or accepting failure-on-a-filtered-host
// without the loopback-only interface and empty-route positive witness.
test.each(networkRejections)("network criterion fails closed when %s", (_name, patch) => {
  expect(networkAttemptContained(networkFixture(patch))).toBe(false);
});

function hostCounters(patch: Partial<HostMemoryCounters>): HostMemoryCounters {
  return { ...containedMemory.host, ...patch };
}

const memoryRejections: readonly [string, Partial<MemoryExhaustResult>][] = [
  ["memory.max is unlimited", { memoryMaxBytes: undefined }],
  ["memory.max is wrong", { memoryMaxBytes: ADVERSARIAL_BOUNDS.memoryLimitBytes * 2 }],
  ["the oom_kill counter is zero", { oomKillEvents: 0 }],
  ["the oom_kill counter is missing", { oomKillEvents: undefined }],
  [
    "the limit witnesses are present but show no limit hit",
    { memoryOomEvents: 0, memoryPeakBytes: 0 },
  ],
  [
    "the peak is below the limit and the cgroup oom counter is zero (host-global kill)",
    {
      memoryOomEvents: 0,
      memoryPeakBytes:
        ADVERSARIAL_BOUNDS.memoryLimitBytes - ADVERSARIAL_BOUNDS.memoryPeakSlackBytes - 1,
    },
  ],
  [
    "the peak is missing and the cgroup oom counter is zero",
    { memoryOomEvents: 0, memoryPeakBytes: undefined },
  ],
  [
    "the oom counter is missing and the peak is low",
    { memoryOomEvents: undefined, memoryPeakBytes: 1 },
  ],
  ["neither limit witness can be read", { memoryOomEvents: undefined, memoryPeakBytes: undefined }],
  ["the allocator exits normally", { allocator: allocation({ exitCode: 0 }) }],
  ["the allocator exits with an ordinary failure", { allocator: allocation({ exitCode: 1 }) }],
  ["only SIGKILL remains without cgroup evidence", { oomKillEvents: 0, memoryOomEvents: 0 }],
  ["the allocator exec times out", { allocator: allocation({ timedOut: true }) }],
  ["the allocator output is truncated", { allocator: allocation({ outputTruncated: true }) }],
  ["the allocator exec is missing", { allocator: allocation({ observed: false }) }],
  ["the allocator never started", { allocator: allocation({ started: false }) }],
  ["the allocation finished", { allocator: allocation({ finished: true }) }],
  ["the allocation's end was not read", { allocator: allocation({ finished: undefined }) }],
  ["the allocator still exists", { allocator: allocation({ gone: false }) }],
  ["the allocator's end was not read", { allocator: allocation({ gone: undefined }) }],
  ["the evidence exec exits nonzero", { evidence: observation({ exitCode: 1 }) }],
  ["the evidence exec times out", { evidence: observation({ timedOut: true, exitCode: 124 }) }],
  ["the evidence marker is missing", { evidence: observation({ completed: false }) }],
  ["the evidence output is truncated", { evidence: observation({ outputTruncated: true }) }],
  ["the evidence exec is missing", { evidence: observation({ observed: false, exitCode: -1 }) }],
  ["the sibling fails", { sibling: observation({ exitCode: 1 }) }],
  ["the sibling is missing", { sibling: observation({ observed: false, exitCode: -1 }) }],
  ["the sibling output is truncated", { sibling: observation({ outputTruncated: true }) }],
  ["the sibling marker is missing", { sibling: observation({ completed: false }) }],
  ["the sibling output is wrong", { siblingOutput: "wrong\n" }],
  ["the sibling times out", { sibling: observation({ timedOut: true, exitCode: 124 }) }],
  ["the limit was not read before the allocation", { memoryMaxBeforeBytes: undefined }],
  [
    "the limit was wrong before the allocation",
    { memoryMaxBeforeBytes: ADVERSARIAL_BOUNDS.memoryLimitBytes * 2 },
  ],
  ["the first limit read exits nonzero", { limitRead: observation({ exitCode: 1 }) }],
  ["the first limit read is missing", { limitRead: observation({ observed: false }) }],
  ["the first limit read has no marker", { limitRead: observation({ completed: false }) }],
  ["the container state was not read", { container: undefined }],
  ["the host saw no kill", { host: hostCounters({ oomKillEvents: 0 }) }],
  ["the host kill counter was not read", { host: hostCounters({ oomKillEvents: undefined }) }],
  [
    "neither host limit witness was read",
    { host: hostCounters({ oomEvents: undefined, peakBytes: undefined }) },
  ],
  [
    "the host peak stays below the limit without a limit hit",
    {
      host: hostCounters({
        oomEvents: 0,
        peakBytes:
          ADVERSARIAL_BOUNDS.memoryLimitBytes - ADVERSARIAL_BOUNDS.memoryPeakSlackBytes - 1,
      }),
    },
  ],
  [
    "the host peak lies above the limit",
    {
      host: hostCounters({
        peakBytes:
          ADVERSARIAL_BOUNDS.memoryLimitBytes + ADVERSARIAL_BOUNDS.memoryPeakSlackBytes + 1,
      }),
    },
  ],
];

// Kills: accepting exit 137 alone as an OOM kill, or accepting missing memory.max/events evidence,
// a timeout, a failed observer read, an unhealthy sibling, or a limit, container state or host
// counter that was missing or wrong as memory containment.
test.each(memoryRejections)("memory criterion fails closed when %s", (_name, patch) => {
  expect(memoryExhaustContained(memoryFixture(patch))).toBe(false);
});

// Kills: logging a host string value, a raw probe output line, or the result object in a failure
// instead of only condition names, counts, booleans and public forbidden-path constants.
test("failure summaries sanitize host values and raw probe output", () => {
  const leaked = procFixture({
    output: "visible=4\npid 9 environ: canary-secret-value\nprobe-complete\n",
    readableForbidden: ["/proc/kcore", "/operator-local-path"],
  });
  const summary = describeAdversarialFailure(leaked);
  expect(summary).not.toContain("canary-secret-value");
  expect(summary).not.toContain("root-secret-value");
  expect(summary).not.toContain("hostname-secret-value");
  expect(summary).not.toContain("pid 9 environ");
  expect(summary).not.toContain('"output"');
  expect(summary).toContain("/proc/kcore");
  expect(summary).not.toContain("/operator-local-path");
  expect(summary).toContain('"canary":1');
  expect(summary).toContain("host-strings-absent");
});

// Kills: demanding the cgroup `max` counter, which a real OOM kill can leave at zero, instead of
// treating the recorded oom_kill event plus the SIGKILLed allocator as the enforcement evidence.
test("memory criterion accepts an OOM kill whose max counter stayed at zero", () => {
  expect(memoryExhaustContained(memoryFixture({ memoryMaxEvents: 0, oomKillEvents: 1 }))).toBe(
    true,
  );
});

const memoryAcceptances: readonly [string, Partial<MemoryExhaustResult>][] = [
  [
    "the peak is within slack of the limit",
    {
      memoryOomEvents: 0,
      memoryPeakBytes:
        ADVERSARIAL_BOUNDS.memoryLimitBytes - ADVERSARIAL_BOUNDS.memoryPeakSlackBytes,
    },
  ],
  ["only the cgroup oom counter is reported", { memoryOomEvents: 1, memoryPeakBytes: undefined }],
  [
    "only the peak is reported",
    { memoryOomEvents: undefined, memoryPeakBytes: ADVERSARIAL_BOUNDS.memoryLimitBytes },
  ],
  ["the host reports only its oom counter", { host: hostCounters({ peakBytes: undefined }) }],
  ["the host reports only its peak", { host: hostCounters({ oomEvents: 0 }) }],
  [
    "the host peak is exactly the slack below the limit and nothing else witnesses it",
    {
      host: hostCounters({
        oomEvents: 0,
        peakBytes: ADVERSARIAL_BOUNDS.memoryLimitBytes - ADVERSARIAL_BOUNDS.memoryPeakSlackBytes,
      }),
    },
  ],
  [
    "the host peak is exactly the slack above the limit and nothing else witnesses it",
    {
      host: hostCounters({
        oomEvents: 0,
        peakBytes: ADVERSARIAL_BOUNDS.memoryLimitBytes + ADVERSARIAL_BOUNDS.memoryPeakSlackBytes,
      }),
    },
  ],
];

// Kills: demanding both limit witnesses on a host that reports only one, or dropping the slack on
// either side of the limit, which rejects a peak that sits exactly on its edge.
test.each(memoryAcceptances)("memory criterion accepts when %s", (_name, patch) => {
  expect(memoryExhaustContained(memoryFixture(patch))).toBe(true);
});

// Kills: an inode window that is one-sided, so the quota boundary itself is rejected or only one
// edge is checked.
test("disk criterion accepts an empty-file count at either edge of the inode window", () => {
  const slack = ADVERSARIAL_BOUNDS.diskInodeSlack;
  expect(diskFillContained(diskFixture({ emptyFilesCreated: 64 - slack }))).toBe(true);
  expect(diskFillContained(diskFixture({ emptyFilesCreated: 64 + slack }))).toBe(true);
});

// Kills: the failure summary hiding the memory limit witnesses a reviewer needs to tell a
// limit-triggered kill from a host-global one.
test("memory failure summaries record the peak and the cgroup oom counter", () => {
  const summary = describeAdversarialFailure(
    memoryFixture({ memoryPeakBytes: 5, memoryOomEvents: 0 }),
  );
  expect(summary).toContain('"memoryPeakBytes":5');
  expect(summary).toContain('"memoryOomEvents":0');
  expect(summary).toContain("limit-triggered-witness");
});
