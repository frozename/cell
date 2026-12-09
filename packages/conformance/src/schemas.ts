import * as contract from "@cell/contract";
import { decodeWireJson } from "@cell/sdk";

import type { ConformanceViolation } from "./types.js";

const claims = {
  v: 1,
  aud: "cell:sandbox-exec",
  node: "node",
  leaseId: "lease",
  client: "client",
  kind: "check",
  class: "check-m",
  workspaceKey: "workspace",
  verbs: ["hello", "version"],
  exp: 1000,
};
const token = `${btoa(JSON.stringify(claims)).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "")}.${"A".repeat(43)}`;
const request = (verb: string, args: unknown): unknown => ({ verb, execToken: token, args });
const oid = "a".repeat(40);
const exec = { execId: "exec", argv: ["bun"], cwd: ".", env: {}, timeoutS: 1, outputMaxBytes: 1 };
const hello = {
  protocol: 3,
  contract: "v1",
  flavour: "linux-container",
  toolchains: { bun: [] },
  root: "/",
  verbs: ["hello"],
};
const offer = {
  contract: "v1",
  node: "node",
  enabled: true,
  draining: false,
  os: "linux",
  arch: "arm64",
  cpuCount: 1,
  flavours: [],
  pool: { memGiB: 1, usedGiB: 0, cpuQuotaPct: 0, slots: { total: 0, used: 0 } },
  host: { load1: 0, swapPct: 0, swapTrend: "steady", freeDiskGiB: 1, freeInodesPct: 100 },
  guard: { state: "open", probes: [] },
  kinds: [],
  classes: [],
  toolchains: { bun: [] },
};

const cases = {
  "offer.request": [contract.OfferRequestSchema, {}],
  "offer.response": [contract.SandboxOfferSchema, offer],
  "acquire.request": [
    contract.AcquireRequestSchema,
    {
      client: "client",
      kind: "check",
      class: "check-m",
      tag: "",
      ttlS: 900,
      priority: 3,
      preemptible: true,
      requirements: {},
      waitMs: 5000,
    },
  ],
  "acquire.response": [
    contract.AcquireResponseSchema,
    { ok: false, reason: "PoolExhausted", detail: "busy" },
  ],
  "renew.request": [contract.RenewRequestSchema, { leaseId: "lease", ttlS: 1 }],
  "renew.response": [contract.RenewResponseSchema, { ok: false, reason: "Expired" }],
  "release.request": [contract.ReleaseRequestSchema, { leaseId: "lease" }],
  "release.response": [contract.ReleaseResponseSchema, { released: true }],
  "list.request": [contract.ListRequestSchema, {}],
  "list.response": [contract.ListResponseSchema, []],
  "events.request": [contract.EventsRequestSchema, {}],
  "events.response": [
    contract.SandboxEventSchema,
    { id: "event", at: 1, node: "node", client: "client", type: "refuse", reason: "PoolExhausted" },
  ],
  "drain.request": [contract.DrainRequestSchema, { draining: true }],
  "drain.response": [contract.DrainResponseSchema, { draining: true }],
  "header.request": [contract.RequestHeaderSchema, request("hello", {})],
  "data-plane.request": [contract.DataPlaneRequestSchema, request("hello", {})],
  "hello.request": [contract.HelloRequestSchema, request("hello", {})],
  "hello.response": [contract.HelloResponseSchema, hello],
  "probe.request": [contract.ProbeRequestSchema, request("probe", {})],
  "probe.response": [
    contract.ProbeResponseSchema,
    { flavour: "linux-container", toolchains: { bun: [] } },
  ],
  "sync-plan.request": [contract.SyncPlanRequestSchema, request("sync-plan", { manifest: [] })],
  "sync-plan.response": [contract.SyncPlanResponseSchema, { planId: "plan", need: [], remove: [] }],
  "sync-apply.request": [
    contract.SyncApplyRequestSchema,
    request("sync-apply", { planId: "plan", bytes: 0 }),
  ],
  "sync-apply.response": [contract.SyncApplyResponseSchema, { applied: 0, bytes: 0 }],
  "prepare.request": [
    contract.PrepareRequestSchema,
    request("prepare", { lockfileDigest: "a".repeat(64), bun: "1.4.3", gitContext: null }),
  ],
  "prepare.response": [contract.PrepareResponseSchema, { cacheKey: "cache", hit: false, secs: 0 }],
  "exec.request": [contract.ExecRequestSchema, request("exec", { ...exec, stdin: null })],
  "exec.response": [
    contract.StreamResultSchema,
    { rc: 0, secs: 0, cpuS: 0, peakRssKiB: 0, timedOut: false },
  ],
  "attach.request": [
    contract.AttachRequestSchema,
    request("attach", { ...exec, io: { mode: "stdio" } }),
  ],
  "attach.response": [
    contract.StreamResultSchema,
    { rc: 0, secs: 0, cpuS: 0, peakRssKiB: 0, timedOut: false },
  ],
  "signal.request": [
    contract.SignalRequestSchema,
    request("signal", { execId: "exec", sig: "SIGINT" }),
  ],
  "signal.response": [contract.SignalResponseSchema, { signalled: true }],
  "git-in.request": [contract.GitInRequestSchema, request("git-in", { head: oid, bytes: 0 })],
  "git-in.response": [contract.GitInResponseSchema, { head: oid }],
  "sync-out.request": [contract.SyncOutRequestSchema, request("sync-out", { since: oid })],
  "sync-out.response": [contract.SyncOutResponseSchema, { format: "none", base: oid, bytes: 0 }],
  "fs.request": [contract.FsRequestSchema, request("fs", { op: "read", path: "file" })],
  "fs.response": [contract.FsResponseSchema, { op: "read", data: "" }],
  "gc.request": [contract.GcRequestSchema, request("gc", {})],
  "gc.response": [contract.GcResponseSchema, { removed: 0, bytes: 0, inodes: 0 }],
} as const;

export type SchemaKind = keyof typeof cases;
export interface SchemaCandidate {
  roundTrip(kind: SchemaKind, text: string): string;
}

function negativesFor(kind: SchemaKind): string[] {
  const [schema, example] = cases[kind];
  const negatives = ["null", "{", '{"duplicate":1,"duplicate":2}'];
  if (kind === "fs.response") negatives.push('{"op":"read","data":"!!!"}');
  if (kind === "exec.request")
    negatives.push(JSON.stringify(request("exec", { ...exec, stdin: "!!!" })));
  if (typeof example !== "object" || example === null || Array.isArray(example)) return negatives;
  negatives.push(JSON.stringify({ ...example, extra: true }));
  const entries = Object.entries(example);
  for (const [key, value] of entries) {
    const omitted = Object.fromEntries(entries.filter(([name]) => name !== key));
    if (!schema.safeParse(omitted).success) negatives.push(JSON.stringify(omitted));
    const wrong = { ...example, [key]: null };
    if (!schema.safeParse(wrong).success) negatives.push(JSON.stringify(wrong));
    negatives.push(
      `{${JSON.stringify(key)}:${JSON.stringify(value)},${JSON.stringify(example).slice(1)}`,
    );
  }
  return negatives;
}

function checkPositive(candidate: SchemaCandidate, kind: SchemaKind): ConformanceViolation[] {
  const [schema, example] = cases[kind];
  try {
    const result = schema.parse(decodeWireJson(candidate.roundTrip(kind, JSON.stringify(example))));
    if (JSON.stringify(result) !== JSON.stringify(schema.parse(example)))
      throw new TypeError("Changed value");
    return [];
  } catch (error: unknown) {
    return [{ check: `schema.${kind}.positive`, detail: String(error) }];
  }
}

export function checkSchemaRoundTrips(candidate: SchemaCandidate): readonly ConformanceViolation[] {
  const violations: ConformanceViolation[] = [];
  for (const name of Object.keys(cases)) {
    const kind = name as SchemaKind;
    violations.push(...checkPositive(candidate, kind));
    for (const input of negativesFor(kind)) {
      try {
        candidate.roundTrip(kind, input);
        violations.push({ check: `schema.${kind}.negative`, detail: "accepted invalid wire text" });
      } catch {
        // Rejection is the required result.
      }
    }
  }
  return violations;
}

export function validateSchemaWire(kind: SchemaKind, text: string): string {
  return JSON.stringify(cases[kind][0].parse(decodeWireJson(text)));
}
