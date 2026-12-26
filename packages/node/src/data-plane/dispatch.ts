import type { RequestHeader, SandboxExecClaimsV1 } from "@cell/contract";

import type { DataPlaneLease, HandleDataPlaneInput } from "./types.js";

import { type ExecLeaseBinding, verifyExecToken } from "../credentials.js";
import {
  exceedsCurrentLimits,
  type ParsedArgs,
  validateArguments,
  validateBody,
} from "./arguments.js";
import { reserveSyncBody } from "./body-budget.js";
import { applyPolicy, idleNeutralVerbs, isImplemented, workspacePolicy } from "./policy.js";
import { errors, failure, type Outcome, ReplyPipe } from "./result.js";
import { readHeader, RequestPipe } from "./wire.js";

type Authorized = {
  lease: DataPlaneLease;
  binding: ExecLeaseBinding;
  claims: SandboxExecClaimsV1;
};

function authorize(
  { clientId, deps }: HandleDataPlaneInput,
  header: RequestHeader,
  lookup = (id: string): DataPlaneLease | undefined => deps.leaseStore.lookup(id),
): Authorized | "lease_invalid" | "preempted" | "grant" {
  const bound: { value?: Omit<Authorized, "claims"> } = {};
  const verified = verifyExecToken({
    token: header.execToken,
    key: deps.execTokenKey,
    now: deps.now(),
    verb: header.verb,
    resolveLeaseBinding(claims) {
      if (claims.node !== deps.node || claims.client !== clientId) return undefined;
      const lease = lookup(claims.leaseId);
      if (lease === undefined) return undefined;
      const binding = {
        ...lease,
        authenticatedClient: clientId,
        // The grant is consulted after binding, lease state and verb grants.
        get maintenanceGranted(): boolean {
          return deps.hasMaintenanceGrant(clientId);
        },
      };
      bound.value = { lease, binding };
      return binding;
    },
  });
  if (!verified.ok) return verified.code === "reject" ? "grant" : verified.code;
  return bound.value === undefined ? "lease_invalid" : { ...bound.value, claims: verified.claims };
}

async function operate(
  input: HandleDataPlaneInput,
  header: RequestHeader,
  args: ParsedArgs,
  auth: Authorized,
  output: ReplyPipe,
): Promise<Outcome> {
  const { deps, clientId } = input;
  const idleNeutral = (args.verb === "version" ? "hello" : args.verb) in idleNeutralVerbs;
  const { exclusive, requiresReady } = workspacePolicy[args.verb];
  const invocation =
    args.verb === "exec" || args.verb === "run" ? { execId: args.args.execId } : {};
  const refreshed: { auth?: Authorized } = {};
  const activity = deps.leaseStore.begin(
    {
      leaseId: auth.lease.id,
      clientId,
      exclusive,
      requiresReadyWorkspace: requiresReady,
      ...(idleNeutral ? { idleNeutral: true } : {}),
      ...invocation,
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
        binding: refreshed.auth.binding,
        handlers: deps.handlers,
        output,
      });
    }
  } catch {
    result = failure(errors.operation);
  }
  output.timeline?.enter("finish");
  const terminated = activity.finish(!idleNeutral && result.ok && !activity.signal.aborted);
  if (terminated !== undefined) return failure(errors[terminated]);
  return activity.signal.aborted ? failure(errors.lease_invalid) : result;
}

type Counter = Parameters<NonNullable<HandleDataPlaneInput["deps"]["observeRejection"]>>[0];

function observe(input: HandleDataPlaneInput, counter: Counter): void {
  try {
    input.deps.observeRejection?.(counter);
  } catch {
    // Instrumentation must not change the request outcome.
  }
}

function bodyFailure(
  input: HandleDataPlaneInput,
  code: Exclude<Awaited<ReturnType<typeof validateBody>>, ParsedArgs | "stopped">,
): Outcome {
  if (code !== "quota") observe(input, "decodeGuardTrips");
  return failure(errors[code === "archiveQuota" ? "quota" : code]);
}

function archiveRejected(args: ParsedArgs): boolean {
  return args.verb === "sync-apply" && args.archive === undefined;
}

function isRejection(outcome: Outcome): boolean {
  return !outcome.ok && (outcome.error.code === "reject" || outcome.error.code === "quota");
}

type Reservation = { readonly release: () => void } | { readonly refused: Outcome };

// Refuse on cheap local state before any body byte is buffered or any budget is held.
function reserveBody(input: HandleDataPlaneInput, args: ParsedArgs, auth: Authorized): Reservation {
  if (args.verb !== "sync-apply" && args.verb !== "git-in") return { release: () => undefined };
  const { exclusive, requiresReady } = workspacePolicy[args.verb];
  const early = input.deps.leaseStore.precheck(
    {
      leaseId: auth.lease.id,
      clientId: input.clientId,
      exclusive,
      requiresReadyWorkspace: requiresReady,
    },
    args.verb === "sync-apply" ? args.args.planId : undefined,
  );
  if (early !== undefined) return { refused: failure(errors[early]) };
  const release = reserveSyncBody(
    auth.lease.id,
    input.clientId,
    args.args.bytes,
    input.deps.bodyBudgetBytes,
    input.deps.bodyBudgetPerClientBytes,
  );
  return release === undefined ? { refused: failure(errors.bodyBudget) } : { release };
}

async function receive(
  input: HandleDataPlaneInput,
  pipe: RequestPipe,
  header: RequestHeader,
  args: ParsedArgs,
  auth: Authorized,
  output: ReplyPipe,
): Promise<Outcome> {
  const authorized = (): boolean => typeof authorize(input, header) !== "string";
  const validated = await validateBody(pipe, args, auth.lease, authorized);
  // Admission states why the lease no longer allows the request, as it does after any body.
  if (validated === "stopped") return await operate(input, header, args, auth, output);
  if (typeof validated === "string") return bodyFailure(input, validated);
  if (archiveRejected(validated)) observe(input, "decodeGuardTrips");
  output.timeline?.enter("admit");
  return await operate(input, header, validated, auth, output);
}

async function dispatch(
  input: HandleDataPlaneInput,
  pipe: RequestPipe,
  output: ReplyPipe,
): Promise<Outcome> {
  const parsed = await readHeader(pipe, input.originalCommand);
  if (parsed === undefined) {
    observe(input, "decodeGuardTrips");
    return failure(errors.header);
  }
  const { verb } = parsed.header;
  const counter =
    verb === "sync-plan" || verb === "sync-apply"
      ? "syncRejects"
      : verb === "git-in"
        ? "gitInRejects"
        : undefined;
  function observed(outcome: Outcome): Outcome {
    if (counter !== undefined && isRejection(outcome)) observe(input, counter);
    return outcome;
  }
  const auth = authorize(input, parsed.header);
  if (typeof auth === "string") return observed(failure(errors[auth]));
  if (parsed.header.verb === "exec" || parsed.header.verb === "run")
    output.timeline?.identify(auth.lease.id);
  if (!isImplemented(parsed.header.verb, auth.lease)) return failure(errors.implementation);
  const args = validateArguments(parsed.json, parsed.header, auth.lease);
  if (args === "duplicateKeys") {
    observe(input, "decodeGuardTrips");
    return observed(failure(errors.reject));
  }
  if (typeof args === "string") return observed(failure(errors[args]));
  const reservation = reserveBody(input, args, auth);
  if ("refused" in reservation) return observed(reservation.refused);
  try {
    return observed(await receive(input, pipe, parsed.header, args, auth, output));
  } finally {
    reservation.release();
  }
}

export async function handleDataPlane(input: HandleDataPlaneInput): Promise<number> {
  const output = new ReplyPipe(input, input.deps.execTimings);
  const pipe = new RequestPipe(
    input.stdin,
    input.deps.readDeadlineMs,
    input.deps.bodyMinBytesPerSecond,
    input.deps.bodyRateGraceMs,
  );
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
