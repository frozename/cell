import * as contract from "@cell/contract";
import { decodeWireJson } from "@cell/sdk";

const dataPlaneJsonLines = {
  "header.request": contract.RequestHeaderSchema,
  "data-plane.request": contract.DataPlaneRequestSchema,
  "hello.request": contract.HelloRequestSchema,
  "hello.response": contract.HelloResponseSchema,
  "probe.request": contract.ProbeRequestSchema,
  "probe.response": contract.ProbeResponseSchema,
  "sync-plan.request": contract.SyncPlanRequestSchema,
  "sync-plan.response": contract.SyncPlanResponseSchema,
  "sync-apply.request": contract.SyncApplyRequestSchema,
  "sync-apply.response": contract.SyncApplyResponseSchema,
  "prepare.request": contract.PrepareRequestSchema,
  "prepare.response": contract.PrepareResponseSchema,
  "exec.request": contract.ExecRequestSchema,
  "attach.request": contract.AttachRequestSchema,
  "signal.request": contract.SignalRequestSchema,
  "signal.response": contract.SignalResponseSchema,
  "git-in.request": contract.GitInRequestSchema,
  "git-in.response": contract.GitInResponseSchema,
  "sync-out.request": contract.SyncOutRequestSchema,
  "sync-out.response": contract.SyncOutResponseSchema,
  "fs.request": contract.FsRequestSchema,
  "fs.response": contract.FsResponseSchema,
  "gc.request": contract.GcRequestSchema,
  "gc.response": contract.GcResponseSchema,
} as const;

export const wireSchemas = {
  ...dataPlaneJsonLines,
  "offer.request": contract.OfferRequestSchema,
  "offer.response": contract.SandboxOfferSchema,
  "acquire.request": contract.AcquireRequestSchema,
  "acquire.response": contract.AcquireResponseSchema,
  "renew.request": contract.RenewRequestSchema,
  "renew.response": contract.RenewResponseSchema,
  "release.request": contract.ReleaseRequestSchema,
  "release.response": contract.ReleaseResponseSchema,
  "list.request": contract.ListRequestSchema,
  "list.response": contract.ListResponseSchema,
  "events.request": contract.EventsRequestSchema,
  "events.response": contract.SandboxEventSchema,
  "drain.request": contract.DrainRequestSchema,
  "drain.response": contract.DrainResponseSchema,
  "exec.response": contract.StreamResultSchema,
  "attach.response": contract.StreamResultSchema,
  "client.claims": contract.SandboxClientClaimsV1Schema,
  "client.procedure": contract.SandboxClientProcedureSchema,
  "control.procedures": contract.ControlProceduresSchema,
  "data-plane.error": contract.DataPlaneErrorSchema,
  "data-plane.error-code": contract.DataPlaneErrorCodeSchema,
  "data-plane.verb": contract.DataPlaneVerbSchema,
  "defer.reason": contract.DeferReasonSchema,
  "entry.metadata": contract.EntryMetadataSchema,
  "epoch.seconds": contract.EpochSSchema,
  "exec.args": contract.ExecArgsSchema,
  "exec.claims": contract.SandboxExecClaimsV1Schema,
  "exec.token": contract.ExecTokenSchema,
  "git.oid": contract.GitOidSchema,
  "lease.id": contract.LeaseIdSchema,
  "lease.info": contract.LeaseSchema,
  "lease.outcome": contract.LeaseOutcomeSchema,
  "manifest.entry": contract.ManifestEntrySchema,
  "network.policy": contract.NetworkPolicySchema,
  "node.refusal": contract.NodeSandboxRefusalSchema,
  resources: contract.ResourcesSchema,
  "sandbox.class": contract.SandboxClassSchema,
  "sandbox.flavour": contract.FlavourSchema,
  "sandbox.kind": contract.SandboxKindSchema,
  "sandbox.refusal": contract.SandboxRefusalSchema,
  toolchains: contract.ToolchainsSchema,
  "write-back.refusal": contract.WriteBackRefusalSchema,
} as const;

export type SchemaKind = keyof typeof wireSchemas;

export function validateSchemaWire(kind: SchemaKind, text: string): string {
  if (Object.hasOwn(dataPlaneJsonLines, kind) && new TextEncoder().encode(text).length > 16777216)
    throw new TypeError("Data-plane JSON line exceeds the byte limit");
  return JSON.stringify(wireSchemas[kind].parse(decodeWireJson(text)));
}
