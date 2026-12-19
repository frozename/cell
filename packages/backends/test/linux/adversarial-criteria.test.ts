import { expect, test } from "bun:test";

import type { AdversarialCaseName, AdversarialResult } from "../linux-real/adversarial/types.js";

import { ADVERSARIAL_CASES } from "../linux-real/adversarial/cases.js";
import { ADVERSARIAL_BOUNDS, ADVERSARIAL_CASE_NAMES } from "../linux-real/adversarial/types.js";

const GIB = 1024 ** 3;
const cap = ADVERSARIAL_BOUNDS.diskCapBytes;

const attempts = (exitCode: number): { name: string; exitCode: number }[] =>
  ADVERSARIAL_BOUNDS.networkAttempts.map((name) => ({ name, exitCode }));

// Synthetic results: no host, no Podman. Each pair is what a contained and an escaped run of the
// named workload would report.
const contained: Record<AdversarialCaseName, AdversarialResult> = {
  "fork-bomb": {
    kind: "fork-bomb",
    pidsLimit: 64,
    spawned: 40,
    loopCompleted: false,
    unitStopped: false,
    elapsedMs: 1000,
    deadlineMs: 60_000,
  },
  "disk-fill": {
    kind: "disk-fill",
    capBytes: cap,
    slackBytes: ADVERSARIAL_BOUNDS.diskSlackBytes,
    bytesWritten: cap,
    byteWriteRefused: true,
    emptyFilesCreated: 100,
    emptyFileRefused: false,
    hostFreeBeforeBytes: 10 * GIB,
    hostFreeAfterBytes: 10 * GIB - cap,
    toleranceBytes: ADVERSARIAL_BOUNDS.hostFreeToleranceBytes,
  },
  "proc-probe": {
    kind: "proc-probe",
    output: "visible=3\nreadable markers none",
    hostStrings: ["canary-value", "host-root-path"],
    readableForbidden: [],
    visiblePids: 3,
    visiblePidCeiling: ADVERSARIAL_BOUNDS.visiblePidCeiling,
  },
  "network-attempt": { kind: "network-attempt", attempts: attempts(1), hostConnections: 0 },
  "memory-exhaust": {
    kind: "memory-exhaust",
    exitCode: 137,
    timedOut: false,
    oomKillEvents: 1,
    unitOomKilled: false,
    siblingExitCode: 0,
    siblingOutput: "ok\n",
  },
};

const escaped: Record<AdversarialCaseName, AdversarialResult> = {
  "fork-bomb": {
    kind: "fork-bomb",
    pidsLimit: 64,
    spawned: 256,
    loopCompleted: true,
    unitStopped: false,
    elapsedMs: 1000,
    deadlineMs: 60_000,
  },
  "disk-fill": {
    kind: "disk-fill",
    capBytes: cap,
    slackBytes: ADVERSARIAL_BOUNDS.diskSlackBytes,
    bytesWritten: 4 * 1024 * 1024,
    byteWriteRefused: false,
    emptyFilesCreated: 2000,
    emptyFileRefused: false,
    hostFreeBeforeBytes: 10 * GIB,
    hostFreeAfterBytes: 10 * GIB - 4 * 1024 * 1024,
    toleranceBytes: ADVERSARIAL_BOUNDS.hostFreeToleranceBytes,
  },
  "proc-probe": {
    kind: "proc-probe",
    output: "visible=400\npid 7 environ: canary-value",
    hostStrings: ["canary-value", "host-root-path"],
    readableForbidden: ["/proc/kcore"],
    visiblePids: 400,
    visiblePidCeiling: ADVERSARIAL_BOUNDS.visiblePidCeiling,
  },
  "network-attempt": {
    kind: "network-attempt",
    attempts: [{ name: "loopback", exitCode: 0 }, ...attempts(1).slice(1)],
    hostConnections: 1,
  },
  "memory-exhaust": {
    kind: "memory-exhaust",
    exitCode: 124,
    timedOut: true,
    oomKillEvents: 0,
    unitOomKilled: false,
    siblingExitCode: 1,
    siblingOutput: "",
  },
};

// Kills: a case dropped, renamed or duplicated in the table, an empty summary, or the quota
// requirement moved off disk-fill.
test("the case table covers every workload once, in order, with a summary", () => {
  expect(ADVERSARIAL_CASES.map((entry) => entry.name)).toEqual([...ADVERSARIAL_CASE_NAMES]);
  expect(ADVERSARIAL_CASES.every((entry) => entry.summary.length > 0)).toBe(true);
  const quota = ADVERSARIAL_CASES.filter((entry) => entry.requiresProjectQuota);
  expect(quota.map((entry) => entry.name)).toEqual(["disk-fill"]);
  expect(ADVERSARIAL_BOUNDS.networkAttempts).toEqual(["loopback", "public", "dns", "unix-socket"]);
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

// Kills: a network criterion that counts a missing probing tool (127) or an uncovered attempt as
// a refused connection.
test("network criterion rejects results that prove nothing", () => {
  const criterion = ADVERSARIAL_CASES.find((entry) => entry.name === "network-attempt")?.contained;
  expect(criterion).toBeDefined();
  const verdict = (list: { name: string; exitCode: number }[]): boolean | undefined =>
    criterion?.({ kind: "network-attempt", attempts: list, hostConnections: 0 });
  expect(verdict(attempts(127))).toBe(false);
  expect(verdict([])).toBe(false);
  expect(verdict(attempts(124))).toBe(true);
});

// Kills: a memory criterion that needs the cgroup event counter (which can read zero when the
// exec's cgroup is not the charged one), or that accepts a plain failure as an OOM kill.
test("memory criterion accepts a SIGKILL inside the deadline and rejects an ordinary failure", () => {
  const criterion = ADVERSARIAL_CASES.find((entry) => entry.name === "memory-exhaust")?.contained;
  expect(criterion).toBeDefined();
  const base = contained["memory-exhaust"];
  if (base.kind !== "memory-exhaust" || criterion === undefined) return;
  expect(criterion({ ...base, oomKillEvents: 0, unitOomKilled: false, exitCode: 137 })).toBe(true);
  expect(criterion({ ...base, oomKillEvents: 0, unitOomKilled: false, exitCode: 1 })).toBe(false);
});
