import { z } from "zod";

import { hasNoCredentialShape, printableText } from "./kinds-and-classes.js";

const nodeRefusals = [
  "SandboxDisabled",
  "KindNotOffered",
  "ClassUnknown",
  "FlavourUnavailable",
  "ToolchainMissing",
  "PoolExhausted",
  "NoMemoryHeadroom",
  "CpuSlotsExhausted",
  "ConcurrencyCap",
  "LoadHigh",
  "SwapHigh",
  "DiskLow",
  "InodesLow",
  "OnBattery",
  "ThermalHigh",
  "InferenceGuardClosed",
  "ClientQuotaExceeded",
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
]);

const exit65 = ["reject", "lease_invalid", "quota"] as const;
const exit69 = ["unavailable", "tool_missing", "preempted"] as const;
export const DataPlaneErrorCodeSchema = z.enum([...exit65, ...exit69]);

const message = printableText(256).min(1).refine(hasNoCredentialShape, "Credential-shaped message");
export const DataPlaneErrorSchema = z.discriminatedUnion("code", [
  z.strictObject({ code: z.literal(["reject", "quota"]), sshExit: z.literal(65), message }),
  z.strictObject({
    code: z.literal("lease_invalid"),
    sshExit: z.literal(65),
    message: z.literal("Invalid lease"),
  }),
  z.strictObject({ code: z.literal(exit69), sshExit: z.literal(69), message }),
]);

export type NodeSandboxRefusal = z.infer<typeof NodeSandboxRefusalSchema>;
export type SandboxRefusal = z.infer<typeof SandboxRefusalSchema>;
export type DeferReason = z.infer<typeof DeferReasonSchema>;
export type DataPlaneErrorCode = z.infer<typeof DataPlaneErrorCodeSchema>;
export type DataPlaneError = z.infer<typeof DataPlaneErrorSchema>;
