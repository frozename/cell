import { z } from "zod";

import type { DataPlaneVerb } from "./verbs.js";

import { KeyedSet } from "../untrusted/index.js";
import { boundedText, Identifier } from "./text.js";

export const SandboxKindSchema = z.enum([
  "check",
  "build",
  "terminal",
  "agent",
  "eval",
  "service",
  "scratch",
  "macos-ui",
]);
export const FlavourSchema = z.enum([
  "linux-container",
  "darwin-native",
  "linux-guest",
  "darwin-vm",
]);
export const OsSchema = z.enum(["linux", "darwin"]);
export const EpochSSchema = z.int();
export const NonnegativeInt = z.int().nonnegative();
export const PositiveInt = z.int().positive();

// diskGiBToBytes rounds diskGiB to whole bytes and rejects anything that is not a safe positive
// integer, so the schema bounds diskGiB to the region that rounds into one: half a byte is the
// smallest budget (it rounds up to a single byte) and 8388607 GiB is the largest whole GiB whose
// byte count stays exactly representable.
const DISK_GIB_MIN = 0.5 / 1024 ** 3;
const DISK_GIB_MAX = 8388607;

export const LeaseIdSchema = Identifier;

const semverPart = /^[0-9A-Za-z-]+$/;
const semverNumber = /^(?:0|[1-9][0-9]*)$/;

function isPrereleasePart(value: string): boolean {
  return semverPart.test(value) && (/[A-Za-z-]/.test(value) || semverNumber.test(value));
}

function isExactSemVer(value: string): boolean {
  const [release, metadata, ...extra] = value.split("+");
  if (
    release === undefined ||
    extra.length > 0 ||
    (metadata !== undefined && !metadata.split(".").every((part) => semverPart.test(part)))
  ) {
    return false;
  }
  const dash = release.indexOf("-");
  const parts = (dash === -1 ? release : release.slice(0, dash)).split(".");
  return (
    parts.length === 3 &&
    parts.every((part) => semverNumber.test(part)) &&
    (dash === -1 ||
      release
        .slice(dash + 1)
        .split(".")
        .every(isPrereleasePart))
  );
}

const maxVersionLength = 256;
export const BunVersion = boundedText(maxVersionLength).refine(
  isExactSemVer,
  "Expected an exact SemVer version",
);

export function unique(values: readonly string[]): boolean {
  return new KeyedSet(values).size === values.length;
}

export const ResourcesSchema = z.strictObject({
  memGiB: z.number().positive(),
  cpuPct: PositiveInt,
  pids: PositiveInt,
  timeoutS: PositiveInt,
  outputMaxBytes: PositiveInt,
  /** Optional per-lease disk budget in GiB; bounds the sandbox tmpfs mounts and workspace sync bytes. */
  diskGiB: z.number().min(DISK_GIB_MIN).max(DISK_GIB_MAX).optional(),
  /** Optional per-lease workspace inode budget; bounds workspace sync entries. */
  inodes: PositiveInt.optional(),
});

export const NetworkPolicySchema = z.strictObject({
  runtime: z.enum(["none", "brokered", "lease-private", "open"]),
  prepare: z.enum(["none", "registry"]),
});

export type SandboxKind = z.infer<typeof SandboxKindSchema>;
type Flavour = z.infer<typeof FlavourSchema>;
export const FLAVOUR_OS = Object.freeze({
  "linux-container": "linux",
  "darwin-native": "darwin",
  "linux-guest": "linux",
  "darwin-vm": "darwin",
} satisfies Record<Flavour, z.infer<typeof OsSchema>>);
// Host OS of each flavour's backend, per the docs/architecture.md flavours table.
export const FLAVOUR_HOST_OS = Object.freeze({
  "linux-container": "linux",
  "darwin-native": "darwin",
  "linux-guest": "darwin",
  "darwin-vm": "darwin",
} satisfies Record<Flavour, z.infer<typeof OsSchema>>);

export type EpochS = z.infer<typeof EpochSSchema>;
export type Resources = z.infer<typeof ResourcesSchema>;
export type NetworkPolicy = z.infer<typeof NetworkPolicySchema>;

type KindPolicy = {
  flavours: readonly Flavour[];
  maxTtlS: number;
  workspaceVerbs: readonly DataPlaneVerb[];
  // Eligibility only: the export verbs are granted per class (SandboxClass.export), never by kind,
  // so they stay out of workspaceVerbs and hasKindVerbs does not admit them.
  exportVerbs?: true;
} & (
  | { runtime: "none"; preemptible: boolean }
  | { runtime: "brokered" | "lease-private"; preemptible?: never }
);

const commonVerbs = new Set<DataPlaneVerb>(["hello", "version", "probe", "exec", "run", "signal"]);
const syncVerbs = ["sync-plan", "sync-apply", "prepare"] as const;
const gitVerbs = ["git-in", "prepare", "sync-out"] as const;

const policy: Record<SandboxKind, KindPolicy> = {
  check: {
    flavours: ["linux-container", "darwin-native"],
    runtime: "none",
    maxTtlS: 900,
    preemptible: true,
    workspaceVerbs: syncVerbs,
    exportVerbs: true,
  },
  build: {
    flavours: ["linux-container", "darwin-native"],
    runtime: "none",
    maxTtlS: 1800,
    preemptible: true,
    workspaceVerbs: syncVerbs,
  },
  terminal: {
    flavours: ["linux-container", "linux-guest"],
    runtime: "none",
    maxTtlS: Infinity,
    preemptible: false,
    workspaceVerbs: gitVerbs,
  },
  agent: {
    flavours: ["linux-container", "linux-guest"],
    runtime: "brokered",
    maxTtlS: 3600,
    workspaceVerbs: [...gitVerbs, "fs", "attach"],
  },
  eval: {
    flavours: ["linux-container"],
    runtime: "brokered",
    maxTtlS: 7200,
    workspaceVerbs: syncVerbs,
  },
  service: {
    flavours: ["linux-container"],
    runtime: "lease-private",
    maxTtlS: 14400,
    workspaceVerbs: [],
  },
  scratch: {
    flavours: ["linux-container"],
    runtime: "none",
    maxTtlS: 7200,
    preemptible: true,
    workspaceVerbs: gitVerbs,
  },
  "macos-ui": {
    flavours: ["darwin-vm"],
    runtime: "brokered",
    maxTtlS: 7200,
    workspaceVerbs: syncVerbs,
  },
};

export function isOfferedKind(kind: SandboxKind): boolean {
  return policy[kind].runtime === "none";
}

export function isKindFlavour({ kind, flavour }: { kind: SandboxKind; flavour: Flavour }): boolean {
  return isOfferedKind(kind) && policy[kind].flavours.includes(flavour);
}

/** Sandbox contract v1 §10: whether a class of this kind may set export: true. */
export function hasKindExportEligibility(kind: SandboxKind): boolean {
  return policy[kind].exportVerbs === true;
}

export function isKindPreemptibility({
  kind,
  preemptible,
}: {
  kind: SandboxKind;
  preemptible: boolean;
}): boolean {
  return policy[kind].preemptible === preemptible;
}

export function hasKindVerbs({
  kind,
  verbs,
}: {
  kind: SandboxKind;
  verbs: readonly DataPlaneVerb[];
}): boolean {
  const { workspaceVerbs } = policy[kind];
  // The node checks the separate maintenance grant for gc on every call.
  return (
    isOfferedKind(kind) &&
    verbs.every((verb) => verb === "gc" || commonVerbs.has(verb) || workspaceVerbs.includes(verb))
  );
}

const exportVerbNames = new Set<DataPlaneVerb>(["export-plan", "export-read"]);

/**
 * Sandbox contract v1 §10.1: the verbs a signed exec claim may carry for the kind, which are its
 * hasKindVerbs grant plus the export verbs for an export-eligible kind. The class grant
 * (SandboxClass.export) is not in the claims: the node checks it at acquire and on every call.
 */
export function hasKindClaimVerbs({
  kind,
  verbs,
}: {
  kind: SandboxKind;
  verbs: readonly DataPlaneVerb[];
}): boolean {
  const exported = verbs.some((verb) => exportVerbNames.has(verb));
  return (
    (!exported || hasKindExportEligibility(kind)) &&
    hasKindVerbs({ kind, verbs: verbs.filter((verb) => !exportVerbNames.has(verb)) })
  );
}

/** Whether a verb list names both export verbs or neither, as claims and `hello` must. */
export function pairsExportVerbs(verbs: readonly DataPlaneVerb[]): boolean {
  return verbs.includes("export-plan") === verbs.includes("export-read");
}

export const SandboxClassSchema = z
  .strictObject({
    id: Identifier,
    kind: SandboxKindSchema,
    flavours: z.tuple([FlavourSchema], FlavourSchema).refine(unique, "Duplicate class flavour"),
    limits: ResourcesSchema,
    maxTtlS: PositiveInt,
    idleTtlS: PositiveInt.optional(),
    network: NetworkPolicySchema,
    // Sandbox contract v1 §10: absent means false, and a node omits it rather than writing false.
    export: z.boolean().optional(),
  })
  .refine((value) => {
    const bounds = policy[value.kind];
    const maxTtlS = value.kind === "terminal" ? value.limits.timeoutS + 60 : bounds.maxTtlS;
    return (
      value.maxTtlS <= maxTtlS &&
      value.network.runtime === bounds.runtime &&
      (value.network.prepare === "none" || value.kind === "check" || value.kind === "build") &&
      value.flavours.every((flavour) => bounds.flavours.includes(flavour))
    );
  }, "Class exceeds the kind policy")
  .refine(
    ({ kind, maxTtlS, idleTtlS }) =>
      kind === "scratch"
        ? idleTtlS !== undefined && idleTtlS <= Math.min(1800, maxTtlS)
        : idleTtlS === undefined,
    "Only scratch has an idle TTL, bounded by its total TTL and 1800 seconds",
  )
  .refine(
    ({ flavours, limits }) =>
      (limits.diskGiB === undefined && limits.inodes === undefined) ||
      flavours.every((flavour) => FLAVOUR_HOST_OS[flavour] === "linux"),
    "Disk and inode budgets are offered only by classes served exclusively by Linux flavours",
  )
  .refine(
    (value) => value.export !== true || hasKindExportEligibility(value.kind),
    "Only an export-eligible kind may grant export",
  );

export const ToolchainsSchema = z.strictObject({
  bun: z.array(BunVersion).refine(unique, "Duplicate Bun version"),
});

export type SandboxClass = z.infer<typeof SandboxClassSchema>;
export type Toolchains = z.infer<typeof ToolchainsSchema>;
