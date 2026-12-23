import {
  type ExecPhase,
  LeaseIdSchema,
  NodeSandboxRefusalSchema,
  SandboxOfferSchema,
} from "@cell/contract";
import { z } from "zod";

import type { ExecTiming } from "./data-plane/exec-timeline.js";
import type { LeaseEvent } from "./lease-schema.js";
import type { WorkspaceAdoptEvent } from "./node-service/workspace-adopt.js";

const taintReasons = [
  "protected-component",
  "escaping-symlink",
  "hardlink",
  "special-file",
  "setuid",
] as const;
const unprovenReasons = [
  "inspector-failed",
  "inspector-timeout",
  "budget-exceeded",
  "manifest-unreadable",
  "publish-pending",
] as const;
function prefixedReasons<Prefix extends string, Reason extends string>(
  prefix: Prefix,
  reasons: readonly Reason[],
): readonly `${Prefix}${Reason}`[] {
  return reasons.map((reason) => `${prefix}${reason}` as const);
}

const header = { node: SandboxOfferSchema.shape.node, atS: z.int() };
const lifecycle = { ...header, leaseId: LeaseIdSchema };
const milliseconds = z.number().nonnegative();
const execPhasesMs = z
  .strictObject({
    request: milliseconds,
    admit: milliseconds,
    spawn: milliseconds,
    run: milliseconds,
    collect: milliseconds,
    finish: milliseconds,
  } satisfies Record<ExecPhase, z.ZodNumber>)
  .partial();

export const NodeLogSchema = z.discriminatedUnion("kind", [
  z.strictObject({ ...lifecycle, kind: z.literal(["acquire", "renew"]), expiresAtS: z.int() }),
  z.strictObject({ ...lifecycle, kind: z.literal("preempt"), reason: z.literal("requested") }),
  z.strictObject({
    ...lifecycle,
    kind: z.literal([
      "release",
      "expire",
      "cleaned",
      "retire",
      "reap",
      "oom",
      "acquire-rollback-failed",
    ]),
  }),
  z.strictObject({ ...header, kind: z.literal("refuse"), code: NodeSandboxRefusalSchema }),
  z.strictObject({
    ...lifecycle,
    kind: z.literal("exec"),
    outcome: z.literal(["exit", "timeout", "error"]),
    wallMs: milliseconds,
    phasesMs: execPhasesMs,
  }),
  z.strictObject({
    ...lifecycle,
    kind: z.literal("workspace-adopt"),
    donorId: LeaseIdSchema.optional(),
    outcome: z.literal([
      "adopted",
      "fallback-fresh",
      "rejected:fence",
      "skipped:backend-unsupported",
      "skipped:no-donor",
      "skipped:over-quota",
      "skipped:revalidate-only",
      "skipped:storage-isolation",
      "skipped:unsupported",
      ...prefixedReasons("rejected:", taintReasons),
      ...prefixedReasons("rejected:", unprovenReasons),
    ]),
    verdict: z
      .literal([
        "clean",
        "drift",
        ...prefixedReasons("tainted:", taintReasons),
        ...prefixedReasons("unproven:", unprovenReasons),
      ])
      .optional(),
  }),
]);

export type NodeLog = z.infer<typeof NodeLogSchema>;
type Diagnostic = { kind: "acquire-rollback-failed"; leaseId: string };

function fields(event: LeaseEvent): object {
  const { atS, kind } = event;
  switch (event.kind) {
    case "refuse":
      return { kind, atS, code: event.reason };
    case "preempt":
      // The only control-plane preemption entry point is a trusted in-process request.
      return { kind, atS, leaseId: event.leaseId, reason: "requested" };
    case "acquire":
    case "renew":
      return { kind, atS, leaseId: event.leaseId, expiresAtS: event.expiresAtS };
    case "release":
    case "expire":
    case "cleaned":
    case "retire":
    case "reap":
    case "oom":
      return { kind, atS, leaseId: event.leaseId };
  }
}

function deliver(action: () => unknown): void {
  try {
    const result = action();
    if (result !== undefined) void Promise.resolve(result).catch(() => undefined);
  } catch {
    // Telemetry sinks must not affect committed operations or other sinks.
  }
}

/**
 * @param sink Delivery is fire-and-forget: asynchronous deliveries run concurrently and may
 * complete out of order. A sink that needs ordering must serialise writes itself; every line
 * carries its own `atS` timestamp. Sink failures are isolated from lease operations.
 */
export function createNodeLogger(
  node: string,
  sink?: (line: string) => void | PromiseLike<void>,
  diagnostic?: (event: Diagnostic) => void,
  adoption?: (event: WorkspaceAdoptEvent) => void,
): {
  event(event: LeaseEvent): void;
  rollbackFailed(leaseId: string, atS: number): void;
  workspaceAdopt(event: WorkspaceAdoptEvent, atS: number): void;
  exec(timing: ExecTiming, atS: number): void;
} {
  function emit(candidate: object): void {
    const parsed = NodeLogSchema.safeParse({ ...candidate, node });
    if (!parsed.success) return;
    const entry = parsed.data;
    if (sink !== undefined) deliver(() => sink(JSON.stringify(entry)));
    const { kind } = entry;
    if (kind === "acquire-rollback-failed" && diagnostic !== undefined) {
      deliver(() => {
        diagnostic({ kind, leaseId: entry.leaseId });
      });
    }
    if (kind === "workspace-adopt" && adoption !== undefined) {
      const { leaseId, donorId, outcome, verdict } = entry;
      deliver(() => {
        adoption({
          kind,
          leaseId,
          outcome,
          ...(donorId === undefined ? {} : { donorId }),
          ...(verdict === undefined ? {} : { verdict }),
        });
      });
    }
  }

  return {
    event: (event): void => {
      if (sink !== undefined) emit(fields(event));
    },
    rollbackFailed: (leaseId, atS): void => {
      emit({ kind: "acquire-rollback-failed", leaseId, atS });
    },
    workspaceAdopt: (event, atS): void => {
      emit({ ...event, atS });
    },
    exec: ({ leaseId, outcome, wallMs, phasesMs }, atS): void => {
      if (sink !== undefined) emit({ kind: "exec", atS, leaseId, outcome, wallMs, phasesMs });
    },
  };
}
