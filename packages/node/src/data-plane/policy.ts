import {
  CONTRACT_VERSION,
  DATA_PLANE_PROTOCOL,
  type DataPlaneVerb,
  GcResponseSchema,
  GitInResponseSchema,
  hasNoCredentialContent,
  hasNoCredentialContentPaced,
  HelloResponseSchema,
  PrepareResponseSchema,
  ProbeResponseSchema,
  SignalResponseSchema,
  SyncApplyResponseSchema,
} from "@cell/contract";
import { parseManifest, parsePlanResponse, WorkPacer } from "@cell/executor";

import type { ExecLeaseBinding } from "../credentials.js";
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
  "signal",
  "prepare",
  "git-in",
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

export const workspacePolicy = {
  hello: { exclusive: false, requiresReady: false },
  version: { exclusive: false, requiresReady: false },
  probe: { exclusive: false, requiresReady: false },
  "sync-plan": { exclusive: true, requiresReady: false },
  "sync-apply": { exclusive: true, requiresReady: false },
  prepare: { exclusive: true, requiresReady: true },
  exec: { exclusive: true, requiresReady: true },
  run: { exclusive: true, requiresReady: true },
  signal: { exclusive: false, requiresReady: false },
  "git-in": { exclusive: true, requiresReady: false },
  "sync-out": { exclusive: true, requiresReady: true },
  fs: { exclusive: true, requiresReady: true },
  attach: { exclusive: true, requiresReady: true },
  gc: { exclusive: false, requiresReady: false },
  // Sandbox contract v1 §10.2 and §10.3; neither verb is implemented yet.
  "export-plan": { exclusive: true, requiresReady: true },
  "export-read": { exclusive: true, requiresReady: true },
} as const satisfies Record<DataPlaneVerb, { exclusive: boolean; requiresReady: boolean }>;

// The version alias uses hello's policy.
export const idleNeutralVerbs = {
  hello: true,
  probe: true,
  signal: true,
  gc: true,
} as const satisfies Partial<Record<DataPlaneVerb, true>>;

type MaintenanceGrant = Pick<ExecLeaseBinding, "maintenanceGranted">;

type Context = { readonly lease: DataPlaneLease; readonly signal: AbortSignal };

type CheckedReply = { success: true; data: unknown } | { success: false };
function checked(reply: CheckedReply): Outcome {
  return reply.success ? structuredResult(reply.data) : failure(errors.operation);
}

function hello(
  lease: DataPlaneLease,
  signedVerbs: readonly DataPlaneVerb[],
  binding: MaintenanceGrant,
): Outcome {
  const verbs = advertised(lease, signedVerbs).filter(
    (verb) => verb !== "gc" || binding.maintenanceGranted,
  );
  return checked(
    HelloResponseSchema.safeParse({
      protocol: DATA_PLANE_PROTOCOL,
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

/** Text up to this length is scanned in one step. */
const oneStepLength = 64 * 1024;

async function credentialFree(
  { argv, cwd, env, stdin }: DataPlaneExecRequest["args"],
  { spend }: WorkPacer,
): Promise<boolean> {
  const values = env.map(([, value]) => value);
  if (values.some((value) => value.includes("\0"))) return false;
  for (const text of [...argv, cwd, ...values]) {
    if (text.length > oneStepLength) {
      if (!(await hasNoCredentialContentPaced(Buffer.from(text), spend))) return false;
      continue;
    }
    if (!hasNoCredentialContent(text)) return false;
    const pause = spend(text.length);
    if (pause !== undefined) await pause;
  }
  return stdin === null || (await hasNoCredentialContentPaced(stdin, spend));
}

/** Yields the event loop between steps, and ends the work at a yield once the lease has ended. */
function leasePacer({ signal }: Context): WorkPacer {
  return new WorkPacer(() => {
    signal.throwIfAborted();
  });
}

async function execute(
  args: DataPlaneExecRequest,
  context: Context,
  handlers: DataPlaneVerbHandlers,
  output: ReplyPipe,
): Promise<Outcome> {
  if (!(await credentialFree(args.args, leasePacer(context)))) return failure(errors.policy);
  const { timeline } = output;
  const result = await handlers.exec(args, {
    ...context,
    ...output.stream,
    ...(timeline === undefined ? {} : { phases: timeline }),
  });
  output.limit(result.outputLimited);
  return result.ok ? executionResult(args, result.reply) : failure(result.error);
}

const replySchemas = {
  "sync-apply": SyncApplyResponseSchema,
  prepare: PrepareResponseSchema,
  gc: GcResponseSchema,
  "git-in": GitInResponseSchema,
};

async function structured(
  request: Exclude<DataPlaneStructuredRequest, { verb: "sync-plan" }>,
  context: Context,
  handlers: DataPlaneVerbHandlers,
): Promise<Outcome> {
  const result = await handlers.structured(request, context);
  return result.ok
    ? checked(replySchemas[request.verb].safeParse(result.reply))
    : failure(result.error);
}

/**
 * The largest manifest and reply take long to validate, so both yield the event loop. A request
 * whose lease has ended stops at the next yield, and the activity then reports how it ended.
 */
async function syncPlan(
  value: unknown,
  context: Context,
  handlers: DataPlaneVerbHandlers,
): Promise<Outcome> {
  const pacer = leasePacer(context);
  const manifest = await parseManifest(value, pacer);
  if (manifest === undefined) return failure(errors.policy);
  const result = await handlers.structured({ verb: "sync-plan", args: { manifest } }, context);
  if (!result.ok) return failure(result.error);
  const reply = await parsePlanResponse(result.reply, pacer);
  return reply === undefined ? failure(errors.operation) : structuredResult(reply);
}

export async function applyPolicy(input: {
  args: ParsedArgs;
  context: Context;
  signedVerbs: readonly DataPlaneVerb[];
  binding: MaintenanceGrant;
  handlers: DataPlaneVerbHandlers;
  output: ReplyPipe;
}): Promise<Outcome> {
  const { args, context, signedVerbs, binding, handlers, output } = input;
  switch (args.verb) {
    case "hello":
    case "version":
      return hello(context.lease, signedVerbs, binding);
    case "probe":
      return probe(context.lease, args.args.bun);
    case "sync-plan":
      return await syncPlan(args.args.manifest, context, handlers);
    case "sync-apply":
      return args.archive === undefined
        ? failure(errors.policy)
        : await structured({ ...args, archive: args.archive }, context, handlers);
    case "exec":
    case "run":
      return await execute(args, context, handlers, output);
    case "prepare":
      return context.lease.toolchains.bun.includes(args.args.bun)
        ? await structured(args, context, handlers)
        : failure(errors.tool);
    case "signal": {
      const result = await handlers.signal(args.args, context);
      return result.ok
        ? checked(SignalResponseSchema.safeParse(result.reply))
        : failure(result.error);
    }
    case "gc":
      return await structured({ verb: args.verb, args: {} }, context, handlers);
    case "git-in":
      return args.body === undefined
        ? failure(errors.reject)
        : await structured(
            { verb: args.verb, args: args.args, body: args.body },
            context,
            handlers,
          );
  }
}
