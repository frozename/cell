import type { RequestHeader, SandboxExecClaimsV1 } from "@cell/contract";

import type { DataPlaneLease, HandleDataPlaneInput } from "./types.js";

import { verifyExecToken } from "../credentials.js";
import { exceedsCurrentLimits, type ParsedArgs, validateArguments } from "./arguments.js";
import { applyPolicy, hasWorkspaceExclusion, isImplemented } from "./policy.js";
import { errors, failure, type Outcome, ReplyPipe } from "./result.js";
import { readHeader, RequestPipe } from "./wire.js";

type Authorized = { lease: DataPlaneLease; claims: SandboxExecClaimsV1 };

function authorize(
  { clientId, deps }: HandleDataPlaneInput,
  header: RequestHeader,
  lookup = (id: string): DataPlaneLease | undefined => deps.leaseStore.lookup(id),
): Authorized | "lease_invalid" | "preempted" | "grant" {
  const bound: { lease?: DataPlaneLease } = {};
  const verified = verifyExecToken({
    token: header.execToken,
    key: deps.execTokenKey,
    now: deps.now(),
    verb: header.verb,
    lease(claims) {
      if (claims.node !== deps.node || claims.client !== clientId) return undefined;
      const lease = lookup(claims.leaseId);
      if (lease === undefined) return undefined;
      bound.lease = lease;
      return { ...lease, authenticatedClient: clientId, maintenanceGranted: false };
    },
    hasMaintenanceGrant: () => deps.hasMaintenanceGrant(clientId),
  });
  if (!verified.ok) return verified.code === "reject" ? "grant" : verified.code;
  return bound.lease === undefined
    ? "lease_invalid"
    : { lease: bound.lease, claims: verified.claims };
}

async function operate(
  input: HandleDataPlaneInput,
  header: RequestHeader,
  args: ParsedArgs,
  auth: Authorized,
  output: ReplyPipe,
): Promise<Outcome> {
  const { deps, clientId } = input;
  const exclusive = hasWorkspaceExclusion(args.verb);
  const refreshed: { auth?: Authorized } = {};
  const activity = deps.leaseStore.begin(
    {
      leaseId: auth.lease.id,
      clientId,
      exclusive,
      requiresReadyWorkspace: exclusive && args.verb !== "sync-plan" && args.verb !== "sync-apply",
    },
    (current) => {
      const checked = authorize(input, header, () => current);
      if (typeof checked === "string") return checked;
      if (!isImplemented(header.verb, checked.lease)) return "implementation";
      if (exceedsCurrentLimits(args, checked.lease)) return "quota";
      refreshed.auth = checked;
      return undefined;
    },
  );
  if (!activity.ok) return failure(errors[activity.code]);

  let result: Outcome = failure(errors.operation);
  try {
    if (!activity.signal.aborted && refreshed.auth !== undefined) {
      result = await applyPolicy({
        args,
        context: { lease: refreshed.auth.lease, signal: activity.signal },
        signedVerbs: refreshed.auth.claims.verbs,
        hasMaintenanceGrant: () => deps.hasMaintenanceGrant(clientId),
        handlers: deps.handlers,
        output,
      });
    }
  } catch {
    result = failure(errors.operation);
  }
  const terminated = activity.finish(result.ok && !activity.signal.aborted);
  if (terminated !== undefined) return failure(errors[terminated]);
  return activity.signal.aborted ? failure(errors.lease_invalid) : result;
}

async function dispatch(
  input: HandleDataPlaneInput,
  pipe: RequestPipe,
  output: ReplyPipe,
): Promise<Outcome> {
  const parsed = await readHeader(pipe, input.originalCommand);
  if (parsed === undefined) return failure(errors.header);
  const auth = authorize(input, parsed.header);
  if (typeof auth === "string") return failure(errors[auth]);
  if (!isImplemented(parsed.header.verb, auth.lease)) return failure(errors.implementation);
  const args = await validateArguments(pipe, parsed.json, parsed.header, auth.lease);
  if (typeof args === "string") return failure(errors[args]);
  return await operate(input, parsed.header, args, auth, output);
}

export async function handleDataPlane(input: HandleDataPlaneInput): Promise<number> {
  const output = new ReplyPipe(input);
  const pipe = new RequestPipe(input.stdin);
  let outcome: Outcome;
  try {
    outcome = await dispatch(input, pipe, output);
  } catch {
    outcome = failure(errors.operation);
  } finally {
    pipe.close();
  }
  return output.finish(outcome);
}
