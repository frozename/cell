import { z } from "zod";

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

const credentialShape =
  /(?:^|[^A-Za-z0-9_-])(?:(?:ll_agt_|gh[pousr]_|github_pat_)[A-Za-z0-9_]{20,}|sk-[A-Za-z0-9_-]{20,}|AKIA[A-Z0-9]{16})/;
const privateKeyHeader = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----/;

export function hasNoCredentialShape(value: string): boolean {
  return !credentialShape.test(value) && !privateKeyHeader.test(value);
}

export function printableText(max: number): z.ZodString {
  return z
    .string()
    .max(max)
    .refine(
      (value) => !/[^ -~]/.test(value) && !value.includes("@@"),
      "Expected printable ASCII without marker delimiters",
    );
}

export const Identifier = printableText(128).min(1);
export const Tag = printableText(128).refine(hasNoCredentialShape, "Credential-shaped value");
export const LeaseIdSchema = z.string().regex(/^[0-9a-f]{32}$/);
const base64url = z.base64url();
export const ExecTokenSchema = z.string().refine((value) => {
  const [payload, mac, ...extra] = value.split(".");
  return (
    payload !== undefined &&
    payload.length >= 2 &&
    base64url.safeParse(payload).success &&
    mac !== undefined &&
    /^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/.test(mac) &&
    extra.length === 0
  );
}, "Expected an unpadded base64url payload and a 32-byte MAC");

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

export const BunVersion = z.string().refine(isExactSemVer, "Expected an exact SemVer version");

export function unique(values: readonly unknown[]): boolean {
  return new Set(values).size === values.length;
}

export const ResourcesSchema = z.strictObject({
  memGiB: z.number().positive(),
  cpuPct: PositiveInt,
  pids: PositiveInt,
  timeoutS: PositiveInt,
  outputMaxBytes: PositiveInt,
});

export const NetworkPolicySchema = z.strictObject({
  runtime: z.enum(["none", "brokered", "lease-private", "open"]),
  prepare: z.enum(["none", "registry"]),
});

export type SandboxKind = z.infer<typeof SandboxKindSchema>;
type Flavour = z.infer<typeof FlavourSchema>;
export type EpochS = z.infer<typeof EpochSSchema>;
export type Resources = z.infer<typeof ResourcesSchema>;
export type NetworkPolicy = z.infer<typeof NetworkPolicySchema>;

const policy: Record<
  SandboxKind,
  {
    flavours: readonly Flavour[];
    runtime: NetworkPolicy["runtime"];
    maxTtlS: number;
  }
> = {
  check: { flavours: ["linux-container", "darwin-native"], runtime: "none", maxTtlS: 900 },
  build: { flavours: ["linux-container", "darwin-native"], runtime: "none", maxTtlS: 1800 },
  terminal: { flavours: ["linux-container", "linux-guest"], runtime: "none", maxTtlS: Infinity },
  agent: { flavours: ["linux-container", "linux-guest"], runtime: "brokered", maxTtlS: 3600 },
  eval: { flavours: ["linux-container"], runtime: "brokered", maxTtlS: 7200 },
  service: { flavours: ["linux-container"], runtime: "lease-private", maxTtlS: 14400 },
  scratch: { flavours: ["linux-container"], runtime: "none", maxTtlS: 7200 },
  "macos-ui": { flavours: ["darwin-vm"], runtime: "brokered", maxTtlS: 7200 },
};

export function isOfferedKind(kind: SandboxKind): boolean {
  return policy[kind].runtime === "none";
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
  })
  .refine((value) => {
    const bounds = policy[value.kind];
    const maxTtlS = value.kind === "terminal" ? value.limits.timeoutS + 60 : bounds.maxTtlS;
    return (
      value.maxTtlS <= maxTtlS &&
      value.network.runtime === bounds.runtime &&
      value.flavours.every((flavour) => bounds.flavours.includes(flavour))
    );
  }, "Class exceeds the kind policy")
  .refine(
    ({ kind, maxTtlS, idleTtlS }) =>
      kind === "scratch"
        ? idleTtlS !== undefined && idleTtlS <= Math.min(1800, maxTtlS)
        : idleTtlS === undefined,
    "Only scratch has an idle TTL, bounded by its total TTL and 1800 seconds",
  );

export const ToolchainsSchema = z.strictObject({
  bun: z.array(BunVersion).refine(unique, "Duplicate Bun version"),
});

export type SandboxClass = z.infer<typeof SandboxClassSchema>;
export type Toolchains = z.infer<typeof ToolchainsSchema>;
