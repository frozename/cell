import { z } from "zod";

import { finalLineStart, protocolStart } from "../output-lines.js";
import { hasNoCredentialContent } from "./credential-policy.js";
import { DisplayText, hasCliPrefix } from "./text.js";

export const AdmissionRefusalSchema = z.enum([
  "PoolMemoryExhausted",
  "CpuQuotaExhausted",
  "ConcurrencyCap",
  "HostMemoryHeadroomLow",
  "LoadHigh",
  "SwapHigh",
  "DiskLow",
  "InodesLow",
  "OnBattery",
  "ThermalHigh",
  "InferenceGuardClosed",
  "ClientQuotaExceeded",
]);

const nodeRefusals = [
  "SandboxDisabled",
  "KindNotOffered",
  "ClassUnknown",
  "FlavourUnavailable",
  "ToolchainMissing",
  ...AdmissionRefusalSchema.options,
  "Draining",
] as const;
const refusals = [...nodeRefusals, "ContractMismatch"] as const;

export const NodeSandboxRefusalSchema = z.enum(nodeRefusals);
export const SandboxRefusalSchema = z.enum(refusals);
export const DeferReasonSchema = z.enum([
  ...refusals,
  "transport",
  "preempted",
  "client_error",
  "ssh",
  "disabled",
  "repo_not_allowed",
  "toolchain_unsupported",
]);

const exit65 = ["reject", "quota"] as const;
const exit69 = ["unavailable", "tool_missing", "preempted"] as const;
export const DataPlaneErrorCodeSchema = z.enum(["reject", "lease_invalid", "quota", ...exit69]);

const message = DisplayText.min(1).refine(
  (value) => !hasCliPrefix(value) && hasNoCredentialContent(value),
);
export const DataPlaneErrorSchema = z.discriminatedUnion("code", [
  z.strictObject({ code: z.literal(exit65), sshExit: z.literal(65), message }),
  z.strictObject({
    code: z.literal("lease_invalid"),
    sshExit: z.literal(65),
    message: z.literal("Invalid lease"),
  }),
  z.strictObject({ code: z.literal(exit69), sshExit: z.literal(69), message }),
]);

export function encodeDataPlaneError(error: DataPlaneError): { line: string; sshExit: 65 | 69 } {
  const { code, message, sshExit } = DataPlaneErrorSchema.parse(error);
  return { line: `@@SANDBOX-ERR ${code} ${message}@@\n`, sshExit };
}

/** The only protocol line allowed before the error is one output-limit line directly before it. */
function validErrorPrefix(text: string): boolean {
  const protocol = text.slice(protocolStart(text));
  return protocol === "" || protocol === "@@SANDBOX-OUTPUT-LIMIT@@\n";
}

/** Decode an authoritative SSH ERR, leaving invalid or contradictory replies to transport handling. */
export function decodeDataPlaneError(stderr: string, sshExit: number): DataPlaneError | undefined {
  if (!stderr.endsWith("\n")) return undefined;
  const start = finalLineStart(stderr);
  const final = /^@@SANDBOX-ERR ([a-z_]+) ([ -~]{1,256})@@$/.exec(stderr.slice(start, -1));
  if (final === null || !validErrorPrefix(stderr.slice(0, start))) return undefined;
  const decoded = DataPlaneErrorSchema.safeParse({ code: final[1], sshExit, message: final[2] });
  return decoded.success ? decoded.data : undefined;
}

export type AdmissionRefusal = z.infer<typeof AdmissionRefusalSchema>;
export type NodeSandboxRefusal = z.infer<typeof NodeSandboxRefusalSchema>;
export type SandboxRefusal = z.infer<typeof SandboxRefusalSchema>;
export type DeferReason = z.infer<typeof DeferReasonSchema>;
export type DataPlaneErrorCode = z.infer<typeof DataPlaneErrorCodeSchema>;
export type DataPlaneErrorInput = z.input<typeof DataPlaneErrorSchema>;
export type DataPlaneError = z.output<typeof DataPlaneErrorSchema>;
