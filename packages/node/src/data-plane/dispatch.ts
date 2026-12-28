import type { RequestHeader, SandboxExecClaimsV1 } from "@cell/contract";

import type { DataPlaneLease, HandleDataPlaneInput } from "./types.js";

import { type ExecLeaseBinding, verifyExecToken } from "../credentials.js";
import {
  exceedsCurrentLimits,
  type ParsedArgs,
  validateArguments,
  validateBody,
  validateEnd,
} from "./arguments.js";
import { reserveEntries, reserveSyncBody } from "./body-budget.js";
import { applyPolicy, idleNeutralVerbs, isImplemented, workspacePolicy } from "./policy.js";
import { RequestPlace } from "./request-places.js";
import { errors, failure, type Outcome, ReplyPipe } from "./result.js";
import { readRequestLine, type RequestLine, RequestPipe } from "./wire.js";

type Credentials = Pick<RequestHeader, "verb" | "execToken">;

type Authorized = {
  lease: DataPlaneLease;
  binding: ExecLeaseBinding;
  claims: SandboxExecClaimsV1;
};

function authorize(
  { clientId, deps }: HandleDataPlaneInput,
  header: Credentials,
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
  header: Credentials,
  args: ParsedArgs,
  auth: Authorized,
  output: ReplyPipe,
  place: RequestPlace,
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
  if (exclusive) place.leave();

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
  if (code !== "quota" && code !== "bodyBudget") observe(input, "decodeGuardTrips");
  return failure(errors[code === "archiveQuota" ? "quota" : code]);
}

function archiveRejected(args: ParsedArgs): boolean {
  return args.verb === "sync-apply" && args.archive === undefined;
}

function rejectionCounter(verb: RequestHeader["verb"]): Counter | undefined {
  if (verb === "sync-plan" || verb === "sync-apply") return "syncRejects";
  return verb === "git-in" ? "gitInRejects" : undefined;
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
  const supplied =
    args.verb === "sync-apply"
      ? input.deps.leaseStore.suppliedMemory?.(auth.lease.id, args.args.planId)
      : undefined;
  const release = reserveSyncBody(
    auth.lease.id,
    input.clientId,
    args.args.bytes,
    input.deps.bodyBudgetBytes,
    input.deps.bodyBudgetPerClientBytes,
    supplied,
  );
  return release === undefined ? { refused: failure(errors.bodyBudget) } : { release };
}

/**
 * Builds the arguments at the last moment they are needed: after the end of input for a request
 * without a body, so an input left open holds only the counted bytes of its line, and before the
 * body for the others, whose few arguments then replace the line.
 */
async function receiveArguments(
  input: HandleDataPlaneInput,
  pipe: RequestPipe,
  line: RequestLine,
  lease: DataPlaneLease,
): Promise<ParsedArgs | Outcome> {
  const hasBody = line.verb === "sync-apply" || line.verb === "git-in";
  const end = hasBody ? undefined : await validateEnd(pipe);
  if (end !== undefined) return bodyFailure(input, end);
  const refused: { code?: Exclude<ReturnType<typeof authorize>, Authorized> } = {};
  const args = await validateArguments(line, lease, () => {
    const auth = authorize(input, line);
    if (typeof auth === "string") refused.code = auth;
    return refused.code === undefined;
  });
  if (args === "stopped") return failure(errors[refused.code ?? "lease_invalid"]);
  if (args === "duplicateKeys") {
    observe(input, "decodeGuardTrips");
    return failure(errors.reject);
  }
  return typeof args === "string" ? failure(errors[args]) : args;
}

async function receiveBody(
  input: HandleDataPlaneInput,
  pipe: RequestPipe,
  line: RequestLine,
  args: ParsedArgs,
  auth: Authorized,
  output: ReplyPipe,
  place: RequestPlace,
): Promise<Outcome> {
  const { bodyBudgetBytes, bodyBudgetPerClientBytes } = input.deps;
  const validated = await validateBody(pipe, args, auth.lease, {
    authorized: () => typeof authorize(input, line) !== "string",
    reserveEntries: (bytes) =>
      reserveEntries(
        auth.lease.id,
        input.clientId,
        bytes,
        bodyBudgetBytes,
        bodyBudgetPerClientBytes,
      ),
  });
  // Admission states why the lease no longer allows the request, as it does after any body.
  if (validated === "stopped") return await operate(input, line, args, auth, output, place);
  if (typeof validated === "string") return bodyFailure(input, validated);
  if (archiveRejected(validated)) observe(input, "decodeGuardTrips");
  output.timeline?.enter("admit");
  return await operate(input, line, validated, auth, output, place);
}

async function dispatch(
  input: HandleDataPlaneInput,
  pipe: RequestPipe,
  output: ReplyPipe,
  place: RequestPlace,
): Promise<Outcome> {
  const line = await readRequestLine(pipe, input.originalCommand, (bytes) =>
    place.holdHeader(bytes),
  );
  if (line === "capacity") return failure(errors.capacity);
  if (line === "malformed") {
    observe(input, "decodeGuardTrips");
    return failure(errors.header);
  }
  const { verb } = line;
  const counter = rejectionCounter(verb);
  function observed(outcome: Outcome): Outcome {
    if (counter !== undefined && isRejection(outcome)) observe(input, counter);
    return outcome;
  }
  const auth = authorize(input, line);
  if (typeof auth === "string") return observed(failure(errors[auth]));
  if (verb === "exec" || verb === "run") output.timeline?.identify(auth.lease.id);
  if (!isImplemented(verb, auth.lease)) return failure(errors.implementation);
  if (!place.bind(auth.lease.id)) return failure(errors.capacity);
  const args = await receiveArguments(input, pipe, line, auth.lease);
  if ("ok" in args) return observed(args);
  const reservation = reserveBody(input, args, auth);
  if ("refused" in reservation) return observed(reservation.refused);
  try {
    return observed(await receiveBody(input, pipe, line, args, auth, output, place));
  } finally {
    reservation.release();
  }
}

export async function handleDataPlane(input: HandleDataPlaneInput): Promise<number> {
  const output = new ReplyPipe(input, input.deps.execTimings);
  // Refused before a byte is read: what the client already holds bounds what it may add.
  const place = RequestPlace.open(input.clientId, input.deps);
  if (place === undefined) return output.finish(failure(errors.capacity));
  const pipe = new RequestPipe(
    input.stdin,
    input.deps.readDeadlineMs,
    input.deps.bodyMinBytesPerSecond,
    input.deps.bodyRateGraceMs,
  );
  let outcome: Outcome;
  try {
    outcome = await dispatch(input, pipe, output, place);
  } catch {
    outcome = failure(errors.operation);
  } finally {
    pipe.close();
    place.release();
  }
  return output.finish(outcome);
}
