import {
  CONTRACT_VERSION,
  type DataPlaneVerb,
  GcResponseSchema,
  hasNoCredentialContent,
  HelloResponseSchema,
  PrepareResponseSchema,
  ProbeResponseSchema,
  SyncApplyResponseSchema,
  SyncPlanRequestSchema,
  SyncPlanResponseSchema,
} from "@cell/contract";

import type { ParsedArgs } from "./arguments.js";
import type {
  DataPlaneExecRequest,
  DataPlaneLease,
  DataPlaneStructuredRequest,
  DataPlaneVerbHandlers,
} from "./types.js";

import {
  errors,
  executionResult,
  failure,
  type Outcome,
  type ReplyPipe,
  structuredResult,
} from "./result.js";

const implemented: ReadonlySet<DataPlaneVerb> = new Set([
  "hello",
  "version",
  "probe",
  "sync-plan",
  "sync-apply",
  "exec",
  "run",
  "prepare",
  "gc",
]);

export function isImplemented(verb: DataPlaneVerb, lease: DataPlaneLease): boolean {
  return implemented.has(verb) && lease.implementedVerbs.includes(verb);
}

function advertised(lease: DataPlaneLease, signedVerbs: readonly DataPlaneVerb[]): DataPlaneVerb[] {
  const granted = new Set(
    signedVerbs.filter((verb) => lease.liveVerbs.includes(verb) && isImplemented(verb, lease)),
  );
  for (const [verb, alias] of [
    ["hello", "version"],
    ["exec", "run"],
  ] as const) {
    if (granted.has(verb) !== granted.has(alias)) {
      granted.delete(verb);
      granted.delete(alias);
    }
  }
  return [...granted];
}

export function hasWorkspaceExclusion(verb: DataPlaneVerb): boolean {
  return verb !== "hello" && verb !== "version" && verb !== "probe" && verb !== "gc";
}

type Context = { readonly lease: DataPlaneLease; readonly signal: AbortSignal };

type CheckedReply = { success: true; data: unknown } | { success: false };
function checked(reply: CheckedReply): Outcome {
  return reply.success ? structuredResult(reply.data) : failure(errors.operation);
}

function hello(
  lease: DataPlaneLease,
  signedVerbs: readonly DataPlaneVerb[],
  hasMaintenanceGrant: () => boolean,
): Outcome {
  const verbs = advertised(lease, signedVerbs).filter(
    (verb) => verb !== "gc" || hasMaintenanceGrant(),
  );
  return checked(
    HelloResponseSchema.safeParse({
      protocol: 3,
      contract: CONTRACT_VERSION,
      flavour: lease.flavour,
      toolchains: lease.toolchains,
      root: lease.root,
      verbs,
    }),
  );
}

function probe(lease: DataPlaneLease, bun: string | undefined): Outcome {
  if (!lease.canServe) return failure(errors.backend);
  if (bun !== undefined && !lease.toolchains.bun.includes(bun)) return failure(errors.tool);
  return checked(
    ProbeResponseSchema.safeParse({ flavour: lease.flavour, toolchains: lease.toolchains }),
  );
}

function credentialFree({ argv, cwd, env, stdin }: DataPlaneExecRequest["args"]): boolean {
  return (
    [...argv, cwd, ...Object.values(env)].every(hasNoCredentialContent) &&
    Object.values(env).every((value) => !value.includes("\0")) &&
    (stdin === null || hasNoCredentialContent(Buffer.from(stdin).toString("latin1")))
  );
}

async function execute(
  args: DataPlaneExecRequest,
  context: Context,
  handlers: DataPlaneVerbHandlers,
  output: ReplyPipe,
): Promise<Outcome> {
  if (!credentialFree(args.args)) return failure(errors.policy);
  const result = await handlers.exec(args, { ...context, ...output.stream });
  output.limit(result.outputLimited);
  return result.ok ? executionResult(args, result.reply) : failure(result.error);
}

const replySchemas = {
  "sync-plan": SyncPlanResponseSchema,
  "sync-apply": SyncApplyResponseSchema,
  prepare: PrepareResponseSchema,
  gc: GcResponseSchema,
};

async function structured(
  request: DataPlaneStructuredRequest,
  context: Context,
  handlers: DataPlaneVerbHandlers,
): Promise<Outcome> {
  const result = await handlers.structured(request, context);
  return result.ok
    ? checked(replySchemas[request.verb].safeParse(result.reply))
    : failure(result.error);
}

export async function applyPolicy(input: {
  args: ParsedArgs;
  context: Context;
  signedVerbs: readonly DataPlaneVerb[];
  hasMaintenanceGrant: () => boolean;
  handlers: DataPlaneVerbHandlers;
  output: ReplyPipe;
}): Promise<Outcome> {
  const { args, context, signedVerbs, hasMaintenanceGrant, handlers, output } = input;
  switch (args.verb) {
    case "hello":
    case "version":
      return hello(context.lease, signedVerbs, hasMaintenanceGrant);
    case "probe":
      return probe(context.lease, args.args.bun);
    case "sync-plan": {
      const parsed = SyncPlanRequestSchema.shape.args.safeParse(args.args);
      return parsed.success
        ? await structured({ verb: args.verb, args: parsed.data }, context, handlers)
        : failure(errors.policy);
    }
    case "sync-apply":
      return args.entries === undefined
        ? failure(errors.policy)
        : await structured({ ...args, entries: args.entries }, context, handlers);
    case "exec":
    case "run":
      return await execute(args, context, handlers, output);
    case "prepare":
      return await structured(args, context, handlers);
    case "gc":
      return await structured({ verb: args.verb, args: {} }, context, handlers);
  }
}
