import type { NodeServiceDependencies, NodeSnapshot } from "@cell/node";

import { expect, test } from "bun:test";
import { dirname, join } from "node:path";

import { ROOT } from "./repo.js";

const CONTROL = "../packages/node/src/control-plane/types.ts";
const SERVICE = "../packages/node/src/node-service/types.ts";
const DATA = "../packages/node/src/data-plane/types.ts";
const ADMISSION = "../packages/node/src/admission.ts";
const ADMISSION_SERVICE = "../packages/node/src/admission-service.ts";

// A key added to or removed from the type fails typecheck until this map is updated.
const DEPENDENCY_SOURCES: Readonly<Record<keyof NodeServiceDependencies, string>> = {
  node: CONTROL,
  databasePath: CONTROL,
  epochSeconds: CONTROL,
  admission: CONTROL,
  controlKeys: CONTROL,
  verifier: CONTROL,
  decodeCredential: CONTROL,
  isOperator: CONTROL,
  execTokenKey: CONTROL,
  execVerbs: CONTROL,
  sshEndpoint: CONTROL,
  hostReport: CONTROL,
  initialDraining: CONTROL,
  eventPageSize: CONTROL,
  pollMs: CONTROL,
  maxStreamS: CONTROL,
  maxStreamsPerClient: CONTROL,
  unconfirmedGraceS: CONTROL,
  onLog: CONTROL,
  onDiagnostic: CONTROL,
  liveLeaseIds: SERVICE,
  inventoryTimeoutMs: SERVICE,
  resolveBackend: SERVICE,
  describeDataPlane: SERVICE,
  hasMaintenanceGrant: SERVICE,
  allowedEnv: SERVICE,
  workspaceRetention: SERVICE,
  dependencyRetention: SERVICE,
  runtimeOptions: SERVICE,
  workspaceReuse: SERVICE,
  workspaceReuseStorage: SERVICE,
  onWorkspaceAdopt: SERVICE,
  bodyBudgetBytes: DATA,
  bodyBudgetPerClientBytes: DATA,
  bodyMinBytesPerSecond: DATA,
  bodyRateGraceMs: DATA,
  readDeadlineMs: DATA,
};

const ADMISSION_SOURCES: Readonly<Record<keyof NodeServiceDependencies["admission"], string>> = {
  catalogue: ADMISSION,
  gateInputs: ADMISSION,
  thresholds: ADMISSION,
  scheduler: ADMISSION,
  priorityCap: ADMISSION,
  activeLeaseLimit: ADMISSION,
  hostFacts: ADMISSION,
  onMeasurementError: ADMISSION,
  maxPending: ADMISSION,
  maxPendingPerClient: ADMISSION,
  pool: ADMISSION_SERVICE,
  selectSlot: ADMISSION_SERVICE,
  poolTotals: CONTROL,
  unmeasuredCommitmentsGiB: CONTROL,
};

const COUNTERS: Readonly<Record<keyof NodeSnapshot["counters"], true>> = {
  orphanUnits: true,
  leakedSlots: true,
  syncRejects: true,
  decodeGuardTrips: true,
};
const PHASES: Readonly<Record<keyof NodeSnapshot["phases"], true>> = {
  stateOpen: true,
  workspaceRecovery: true,
  request: true,
  sweep: true,
  shutdown: true,
};

const SECTIONS = [
  "## Install",
  "## Configuration keys",
  "## Upgrade",
  "## Rollback",
  "## GC retention",
  "## Credential rotation",
  "## Reading the snapshot",
];

const docsDir = join(ROOT, "docs");
const guide = await Bun.file(join(docsDir, "operator-guide.md")).text();
const contract = await Bun.file(join(docsDir, "contracts", "sandbox-v1.md")).text();
const admissionSource = await Bun.file(join(docsDir, ADMISSION)).text();

function expectedLinks(): { label: string; key: string; target: string }[] {
  const top = Object.entries(DEPENDENCY_SOURCES).map(([key, target]) => ({
    label: key,
    key,
    target,
  }));
  const nested = Object.entries(ADMISSION_SOURCES).map(([key, target]) => ({
    label: `admission.${key}`,
    key,
    target,
  }));
  return [...top, ...nested];
}

function declares(source: string, key: string): boolean {
  return source.split("\n").some((line) => {
    const text = line.trim().replace(/^readonly /, "");
    return text.startsWith(key) && "?(:".includes(text.charAt(key.length));
  });
}

// Kills: a configuration key left out of the guide, or listed without its own source link.
test("the guide links every configuration key individually in one table row", () => {
  const rows = guide.split("\n").filter((line) => line.startsWith("| ["));
  for (const { label, target } of expectedLinks()) {
    const matching = rows.filter((row) => row.startsWith(`| [\`${label}\`](${target}) `));
    expect({ label, rows: matching.length }).toEqual({ label, rows: 1 });
  }
});

// Kills: a key link that points at a file that no longer declares that key.
test("every linked source file exists and declares its key", async () => {
  for (const { label, key, target } of expectedLinks()) {
    const file = Bun.file(join(dirname(join(docsDir, "x")), target));
    expect({ label, exists: await file.exists() }).toEqual({ label, exists: true });
    expect({ label, declared: declares(await file.text(), key) }).toEqual({
      label,
      declared: true,
    });
  }
});

// Kills: dropping an operator task section, or documenting a snapshot field that was renamed.
test("the guide covers each operator task and every snapshot field", () => {
  for (const heading of SECTIONS) expect(guide).toContain(`${heading}\n`);
  for (const name of [...Object.keys(COUNTERS), ...Object.keys(PHASES)]) {
    expect({ name, documented: guide.includes(`\`${name}\``) }).toEqual({
      name,
      documented: true,
    });
  }
});

function row(label: string): string {
  return guide.split("\n").find((line) => line.startsWith(`| [\`${label}\`]`)) ?? "";
}

function defaultOf(pattern: RegExp): string {
  return pattern.exec(admissionSource)?.[1] ?? "";
}

// Kills: a documented queue-bound default that differs from the one the node applies.
test("the guide states the node's queue bound defaults", () => {
  const defaults = [
    { label: "admission.maxPending", value: defaultOf(/const DEFAULT_MAX_PENDING = (\d+);/) },
    {
      label: "admission.maxPendingPerClient",
      value: defaultOf(/const DEFAULT_MAX_PENDING_PER_CLIENT = (\d+);/),
    },
  ];
  for (const { label, value } of defaults) {
    expect({ label, value: value === "" }).toEqual({ label, value: false });
    expect({ label, stated: row(label).includes(`The default is ${value}.`) }).toEqual({
      label,
      stated: true,
    });
  }
});

// Kills: dropping the immediate-refusal behaviour or the §3.4 link, or a link whose anchor no longer exists.
test("the guide explains the immediate queue-full refusal and links §3.4", () => {
  for (const text of [
    "refused at once with `ConcurrencyCap`",
    "`ClientAcquireQueueFull`",
    "`AcquireQueueFull`",
    "[§3.4](contracts/sandbox-v1.md#34-refusal-reasons)",
  ]) {
    expect({ text, present: guide.includes(text) }).toEqual({ text, present: true });
  }
  expect(contract).toContain("\n### 3.4 Refusal reasons\n");
});
