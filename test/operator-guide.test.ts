import type { NodeServiceDependencies, NodeSnapshot } from "@cell/node";

import { EXEC_PHASES } from "@cell/contract";
import { expect, test } from "bun:test";
import { join } from "node:path";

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
  onInventoryDiagnostic: SERVICE,
  resolveBackend: SERVICE,
  describeDataPlane: SERVICE,
  hasMaintenanceGrant: SERVICE,
  allowedEnv: SERVICE,
  workspaceRetention: SERVICE,
  leaseRetentionDays: SERVICE,
  dependencyRetention: SERVICE,
  runtimeOptions: SERVICE,
  workspaceReuse: SERVICE,
  workspaceReuseStorage: SERVICE,
  onWorkspaceAdopt: SERVICE,
  maxInspections: SERVICE,
  maxInspectionsPerClient: SERVICE,
  contentStore: SERVICE,
  contentCollectIntervalS: SERVICE,
  execTimings: SERVICE,
  checkCache: SERVICE,
  gitIn: SERVICE,
  monotonicMs: SERVICE,
  maxRequestsPerClient: DATA,
  maxRequestsPerLease: DATA,
  headerBudgetPerClientBytes: DATA,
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
  gitInRejects: true,
  decodeGuardTrips: true,
};
const PHASES: Readonly<Record<keyof NodeSnapshot["phases"], true>> = {
  stateOpen: true,
  workspaceRecovery: true,
  request: true,
  sweep: true,
  shutdown: true,
};

const EXEC: Readonly<Record<keyof NonNullable<NodeSnapshot["exec"]>, true>> = {
  boundsMs: true,
  outcomes: true,
  wall: true,
  phases: true,
};

const CHECK_CACHE: Readonly<Record<keyof NonNullable<NodeSnapshot["checkCache"]>, true>> = {
  miss: true,
  match: true,
  mismatch: true,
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

// The exported type that declares each key, by the file a guide row links to. The nested
// admission object is declared by three types, one per linked file.
const DEPENDENCY_TYPES: Readonly<Record<string, string>> = {
  [CONTROL]: "ControlPlaneDependencies",
  [SERVICE]: "NodeServiceDependencies",
  [DATA]: "DataPlaneDependencies",
};
const ADMISSION_TYPES: Readonly<Record<string, string>> = {
  [ADMISSION]: "AdmissionOptions",
  [ADMISSION_SERVICE]: "AdmissionServiceOptions",
  [CONTROL]: "ControlAdmission",
};

type ExpectedLink = { label: string; key: string; target: string; typeName: string };

function expectedLinks(): ExpectedLink[] {
  const top = Object.entries(DEPENDENCY_SOURCES).map(([key, target]) => ({
    label: key,
    key,
    target,
    typeName: DEPENDENCY_TYPES[target] ?? "",
  }));
  const nested = Object.entries(ADMISSION_SOURCES).map(([key, target]) => ({
    label: `admission.${key}`,
    key,
    target,
    typeName: ADMISSION_TYPES[target] ?? "",
  }));
  return [...top, ...nested];
}

function stripComments(source: string): string {
  return source.replaceAll(/\/\*[\s\S]*?\*\//g, "").replaceAll(/^\s*\/\/.*$/gm, "");
}

/** The text of `type <name> = ...` up to its terminating semicolon, comments removed. */
function typeStatement(source: string, name: string): string {
  const text = stripComments(source);
  const padded = `\n${text}`;
  const found = [`\ntype ${name} =`, `\nexport type ${name} =`]
    .map((prefix) => padded.indexOf(prefix))
    .filter((index) => index >= 0);
  const start = found.length === 0 ? -1 : Math.min(...found);
  let depth = 0;
  for (let index = Math.max(start, 0); start >= 0 && index < text.length; index++) {
    const char = text.charAt(index);
    if ("{([".includes(char)) depth++;
    else if ("})]".includes(char)) depth--;
    else if (char === ";" && depth === 0) return text.slice(start, index);
  }
  return "";
}

/** Members declared directly by the object literal types of a statement, nested ones excluded. */
function ownKeys(statement: string): string[] {
  let depth = 0;
  let flat = "";
  for (const char of statement) {
    if (char === "}") {
      depth--;
      if (depth === 0) flat += ";";
    }
    if (depth === 1) flat += char;
    if (char === "{") depth++;
  }
  return flat.split(";").flatMap((member) => {
    const name = /^(\w+)\??\s*[(:]/.exec(member.trim().replace(/^readonly\s+/, ""))?.[1];
    return name === undefined ? [] : [name];
  });
}

function outsideBraces(statement: string): string {
  let depth = 0;
  let flat = "";
  for (const char of statement) {
    if (char === "}") depth--;
    if (depth === 0) flat += char;
    if (char === "{") depth++;
  }
  return flat;
}

/** The string literal keys of a top-level `Omit<T, "a" | "b">` or `Pick<T, ...>`; member types are ignored. */
function wrapped(statement: string, wrapper: "Omit" | "Pick"): string[] {
  const outer = outsideBraces(statement);
  const open = outer.indexOf(`${wrapper}<`);
  const body = open < 0 ? "" : outer.slice(open + wrapper.length + 1);
  const comma = body.indexOf(",");
  const close = body.indexOf(">", comma);
  const list = comma < 0 || close < 0 ? "" : body.slice(comma + 1, close);
  return [...list.matchAll(/"(\w+)"/g)].map((match) => match[1] ?? "");
}

async function readTarget(target: string): Promise<string> {
  return await Bun.file(join(docsDir, target)).text();
}

async function declaredKeys(target: string, typeName: string): Promise<string[]> {
  return ownKeys(typeStatement(await readTarget(target), typeName));
}

function unique(keys: readonly string[]): string[] {
  return [...new Set(keys)].sort();
}

/** The configuration surface as the exported declarations define it. */
async function declaredSurface(): Promise<{ dependencies: string[]; admission: string[] }> {
  const service = typeStatement(await readTarget(SERVICE), "NodeServiceDependencies");
  const inherited = (await declaredKeys(CONTROL, "ControlPlaneDependencies")).filter(
    (key) => !wrapped(service, "Omit").includes(key),
  );
  const nested = typeStatement(await readTarget(CONTROL), "ControlAdmission");
  const admission = [
    ...(await declaredKeys(ADMISSION, "AdmissionOptions")),
    ...(await declaredKeys(ADMISSION_SERVICE, "AdmissionServiceOptions")),
    ...ownKeys(nested),
  ].filter((key) => !wrapped(nested, "Omit").includes(key));
  return {
    dependencies: unique([...inherited, ...ownKeys(service), ...wrapped(service, "Pick")]),
    admission: unique(admission),
  };
}

type GuideRow = { section: string; label: string; target: string };

function guideRows(): GuideRow[] {
  const rows: GuideRow[] = [];
  let section = "";
  for (const line of guide.split("\n")) {
    if (line.startsWith("#")) section = line.replace(/^#+\s*/, "");
    const match = /^\| \[`([\w.]+)`\]\(([^)]+)\) +\|/.exec(line);
    if (match !== null) rows.push({ section, label: match[1] ?? "", target: match[2] ?? "" });
  }
  return rows;
}

// Kills: the declaration reader counting nested members, comment text or Omit/Pick arguments as keys.
test("the declaration reader returns only the members an object type declares directly", () => {
  const sample = `export type Sample = Omit<Base, "gone"> & {
  /** a: not; a member { b: 1 } */
  readonly a?: number;
  b(x: { c: string; d: string }): void;
  e?: () => void;
  i(): Pick<Inner, "j">;
} & Pick<Other, "f" | "g">;
type Next = { h: string };`;
  const statement = typeStatement(sample, "Sample");
  expect(ownKeys(statement)).toEqual(["a", "b", "e", "i"]);
  expect(wrapped(statement, "Omit")).toEqual(["gone"]);
  expect(wrapped(statement, "Pick")).toEqual(["f", "g"]);
  expect(typeStatement(sample, "Next")).toBe("type Next = { h: string }");
  expect(typeStatement(sample, "Missing")).toBe("");
});

// Kills: a stale or duplicated row, a key documented in the wrong table, or a declared key with no row.
test("each guide table lists exactly the keys its exported type declarations define", async () => {
  const declared = await declaredSurface();
  expect(unique(Object.keys(DEPENDENCY_SOURCES))).toEqual(declared.dependencies);
  expect(unique(Object.keys(ADMISSION_SOURCES))).toEqual(declared.admission);

  const rows = guideRows();
  const admissionRows = rows.filter((entry) => entry.section === "Admission keys");
  const otherRows = rows.filter((entry) => entry.section !== "Admission keys");
  expect(admissionRows.map((entry) => entry.label).sort()).toEqual(
    ["admission", ...declared.admission.map((key) => `admission.${key}`)].sort(),
  );
  expect(otherRows.map((entry) => entry.label).sort()).toEqual(
    declared.dependencies.filter((key) => key !== "admission"),
  );
});

// Kills: a configuration key left out of the guide, or listed without its own source link.
test("the guide links every configuration key individually in one table row", () => {
  const rows = guide.split("\n").filter((line) => line.startsWith("| ["));
  for (const { label, target } of expectedLinks()) {
    const matching = rows.filter((row) => row.startsWith(`| [\`${label}\`](${target}) `));
    expect({ label, rows: matching.length }).toEqual({ label, rows: 1 });
  }
});

// Kills: a key link that points at a file whose named type no longer declares that key.
test("every linked source file declares its key on the exported type", async () => {
  for (const { label, key, target, typeName } of expectedLinks()) {
    expect({ label, typeName: typeName === "" }).toEqual({ label, typeName: false });
    const file = Bun.file(join(docsDir, target));
    expect({ label, exists: await file.exists() }).toEqual({ label, exists: true });
    const keys = ownKeys(typeStatement(await file.text(), typeName));
    expect({ label, declared: keys.includes(key) }).toEqual({ label, declared: true });
  }
});

// Kills: dropping an operator task section, or documenting a snapshot field that was renamed.
test("the guide covers each operator task and every snapshot field", () => {
  for (const heading of SECTIONS) expect(guide).toContain(`${heading}\n`);
  for (const name of [
    ...Object.keys(COUNTERS),
    ...Object.keys(PHASES),
    ...Object.keys(EXEC),
    ...EXEC_PHASES,
    ...Object.keys(CHECK_CACHE),
  ]) {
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

// Kills: leaving operators to restart into the same backend scope while a removal child is unproven.
test("the guide documents bounded fetch cleanup failure and safe recovery", () => {
  for (const text of [
    "wait at most 60 seconds",
    "reservation is not released by the timeout",
    "fence the backend scope",
    "Restart only after that proof",
  ]) {
    expect({ text, present: guide.includes(text) }).toEqual({ text, present: true });
  }
});

// Kills: an unqualified shielding guarantee that contradicts the readiness sweep's interrupted-fetch removal.
test("the guide documents the readiness exception to fetch shielding", () => {
  for (const text of [
    "first dependency fill's readiness sweep",
    "deliberately removes an interrupted fetch container beside its same-ID lease container",
  ]) {
    expect({ text, present: guide.includes(text) }).toEqual({ text, present: true });
  }
});

// Kills: describing readiness as proof of targeted stop or omitting where to find the probe detail.
test("the guide distinguishes backend readiness from targeted stop support", () => {
  expect(guide).toContain("Readiness alone does not confirm targeted stop support.");
  expect(guide).toContain("`detail` returned by the Linux backend's `probe()`");
  expect(guide).toContain("`/proc/sys/kernel/yama/ptrace_scope`");
});

// Kills: omitting the runtime ptrace policy requirement or its scope for new proofs.
test("the guide scopes ptrace policy changes to new proofs", () => {
  expect(guide).toContain("must stay at `1` or higher while the node runs");
  expect(guide).toContain("a change applies only to new proofs");
});
