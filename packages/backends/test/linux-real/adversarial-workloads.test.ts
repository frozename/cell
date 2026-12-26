import { readEnv } from "@cell/executor";
import { afterAll, beforeAll, expect } from "bun:test";
import { getuid } from "node:process";

import type { DiskFillSlot } from "./adversarial/disk-fill.js";
import type { AdversarialHarness } from "./adversarial/harness.js";
import type {
  AdversarialCaseName,
  AdversarialResult,
  DiskFillResult,
} from "./adversarial/types.js";

import { ADVERSARIAL_CASES } from "./adversarial/cases.js";
import { runDiskFill } from "./adversarial/disk-fill.js";
import { describeAdversarialFailure } from "./adversarial/failure-summary.js";
import { runForkBomb } from "./adversarial/fork-bomb.js";
import { createHarness } from "./adversarial/harness.js";
import {
  createMemoryHostObserver,
  evidenceSliceName,
  userSliceCgroup,
} from "./adversarial/host-evidence.js";
import { runReportedMemoryExhaust } from "./adversarial/memory-exhaust.js";
import { runNetworkAttempt } from "./adversarial/network-attempt.js";
import { runProcProbe } from "./adversarial/proc-probe.js";
import { podman } from "./backend-fixture.js";
import { realPodmanGate, realPodmanTest } from "./preflight.js";

type Runner = (harness: AdversarialHarness) => Promise<AdversarialResult>;

const SLOT_NAME = "slot-0";
const requireAll = readEnv("CELL_REQUIRE_ADVERSARIAL_ALL") === "1";
const provisionedWorkspaces = readEnv("CELL_REAL_QUOTA_WORKSPACES");
const provisionedProjectText = readEnv("CELL_REAL_QUOTA_SLOT_PROJECT");

function parseProject(value: string | undefined): number | undefined {
  if (value === undefined || !/^\d+$/.test(value)) return undefined;
  const project = Number.parseInt(value, 10);
  return Number.isSafeInteger(project) && project > 0 ? project : undefined;
}

function diskSlot(): DiskFillSlot | undefined {
  const project = parseProject(provisionedProjectText);
  if (provisionedWorkspaces === undefined || project === undefined) return undefined;
  return { workspaces: provisionedWorkspaces, name: SLOT_NAME, project };
}

// The operator gate is a demand for evidence, so it cannot be combined with the local opt-out:
// passing CI=true makes the preflight treat missing Linux/Podman preconditions as required.
const ready = requireAll ? await realPodmanGate({ CI: "true" }) : await realPodmanGate();
const plainTest = realPodmanTest(ready);
const slot = diskSlot();
const quotaTest = realPodmanTest(requireAll || (ready && slot !== undefined));

if (ready && slot === undefined && !requireAll) {
  console.error(
    "disk-fill NOT EXERCISED: no operator-provisioned project-quota slot handover; " +
      "CI green is not disk-fill evidence",
  );
}

const harness = createHarness({ label: "shared" });
const evidenceSlice = evidenceSliceName();
const memoryHarness = createHarness({ label: "memory-exhaust", evidenceSlice });
const diskHarness =
  slot === undefined
    ? undefined
    : createHarness({
        label: "disk-fill",
        workspaceRoot: slot.workspaces,
        workspaceSlots: [{ name: slot.name, project: slot.project }],
      });

async function runProvisionedDiskFill(): Promise<DiskFillResult> {
  if (slot === undefined || diskHarness === undefined) {
    throw new Error("disk-fill NOT PROVISIONED: operator slot handover is missing or invalid");
  }
  return await runDiskFill(diskHarness, slot);
}

async function runPreparedMemoryExhaust(): Promise<AdversarialResult> {
  const uid = getuid?.();
  if (uid === undefined) throw new Error("Linux service identity is unavailable");
  const host = createMemoryHostObserver({ cgroup: userSliceCgroup(uid, evidenceSlice), podman });
  // Prepared here, not in beforeAll: a slice that cannot start must fail this case alone.
  await memoryHarness.prepare();
  return await runReportedMemoryExhaust(memoryHarness, host, (line) => {
    console.error(line);
  });
}

const runners: Record<AdversarialCaseName, Runner> = {
  "fork-bomb": runForkBomb,
  "disk-fill": runProvisionedDiskFill,
  "proc-probe": runProcProbe,
  "network-attempt": runNetworkAttempt,
  "memory-exhaust": runPreparedMemoryExhaust,
};

async function cleanupHarnesses(): Promise<void> {
  const harnesses = [harness, memoryHarness, ...(diskHarness === undefined ? [] : [diskHarness])];
  const failures: Error[] = [];
  for (const candidate of harnesses) {
    try {
      await candidate.cleanup();
    } catch {
      failures.push(new Error("adversarial harness cleanup failed"));
    }
  }
  if (failures.length > 0) {
    throw new AggregateError(failures, `cleanup failed in ${String(failures.length)} harness(es)`);
  }
}

beforeAll(async () => {
  if (!ready) return;
  await harness.prepare();
  await diskHarness?.prepare();
});

// Longer than the default hook limit, so a slice stop that hits its own bound is reported and the
// harnesses after it are still cleaned up.
afterAll(async () => {
  if (ready) await cleanupHarnesses();
}, 60_000);

for (const adversarial of ADVERSARIAL_CASES) {
  const test = adversarial.requiresProjectQuota ? quotaTest : plainTest;
  // Kills: a backend change that lets a hostile workload past its limits (fork, disk, process
  // visibility, network or memory), or a case that stops running the workload it names.
  test(`adversarial workload ${adversarial.name} stays contained`, async () => {
    const result = await runners[adversarial.name](harness);
    expect(result.kind).toBe(adversarial.name);
    // The failure text is a sanitized condition summary: host strings and probe output never log.
    expect(adversarial.contained(result) ? "contained" : describeAdversarialFailure(result)).toBe(
      "contained",
    );
  }, 180_000);
}
