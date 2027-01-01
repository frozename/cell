import {
  AcquireResponseSchema,
  type DataPlaneErrorCode,
  type DataPlaneVerb,
  decodeExecToken,
  type DeferReason,
  formatDeferMarker,
  formatTimeoutMarker,
  HelloRequestSchema,
  type LeaseOutcome,
  neutralizeChildText,
  prepareArchive,
  PrepareRequestSchema,
  type PrepareResponse,
  PrepareResponseSchema,
  ReleaseRequestSchema,
  SignalRequestSchema,
  SyncApplyRequestSchema,
  SyncPlanRequestSchema,
  SyncPlanResponseSchema,
} from "@cell/contract";
import { KeyedMap } from "@cell/contract/untrusted";

import { type ClientGrant, DeferError, type RunClientDependencies } from "./client-api.js";
import { type ClientOptions, parseClientOptions } from "./client-options.js";
import { startRenewing } from "./client-renewal.js";
import { exportResults, requireExportVerbs, type RunClientExport } from "./run-export.js";
import { createTerminalSanitizer } from "./terminal-sanitizer.js";
import { ContractMismatchError } from "./version.js";
import { buildCliAcquire, buildCliExec, mapCliClass, parseHello } from "./wire.js";

type LocalClient = Awaited<ReturnType<RunClientDependencies["readLocal"]>>;
type DataClient = Awaited<ReturnType<RunClientDependencies["connect"]>>;

export type RunClientOutcome = {
  readonly rc: number;
  readonly deferReason: DeferReason | undefined;
  /**
   * The node's own code when a deferred run ended on its refusal of a data-plane request, where
   * `deferReason` covers several: a read over the export tar cap carries `quota` beside `client_error`.
   */
  readonly deferRefusal?: DataPlaneErrorCode;
  /** Exact text successfully written to the stdout sink, truncated to a UTF-8 prefix of at most 16 MiB. */
  readonly stdout: string;
  /** Exact text successfully written to the stderr sink, truncated to a UTF-8 prefix of at most 16 MiB. */
  readonly stderr: string;
  readonly stdoutTruncated: boolean;
  readonly stderrTruncated: boolean;
  /** Present only when the caller opted in to export and the run reached a verified export. */
  readonly export?: RunClientExport;
};

type RunResult = { readonly rc: number; readonly export?: RunClientExport };

// The copy adds no new order of memory exposure beyond the largest protocol line the client already accepts.
const outcomeCaptureBytes = 16 * 1024 * 1024;

type Utf8Prefix = { readonly text: string; readonly bytes: number };
type StreamCapture = {
  readonly append: (text: string) => void;
  readonly text: () => string;
  readonly truncated: () => boolean;
};
type OutputCapture = {
  readonly sinks: Pick<RunClientDependencies, "writeStdout" | "writeStderr">;
  readonly outcome: (
    rc: number,
    deferReason: DeferReason | undefined,
    extra?: OutcomeExtra,
  ) => RunClientOutcome;
};
type OutcomeExtra = {
  readonly deferRefusal?: DataPlaneErrorCode | undefined;
  readonly export?: RunClientExport | undefined;
};

/** The UTF-8 length of the character at `index`; 4 also means that it takes two UTF-16 units. */
function utf8Length(text: string, index: number): 1 | 2 | 3 | 4 {
  const code = text.charCodeAt(index);
  if (code <= 0x7f) return 1;
  if (code <= 0x7ff) return 2;
  if (code >= 0xd800 && code <= 0xdbff) {
    const next = text.charCodeAt(index + 1);
    if (next >= 0xdc00 && next <= 0xdfff) return 4;
  }
  return 3;
}

function utf8Prefix(text: string, limit: number): Utf8Prefix {
  let bytes = 0;
  let index = 0;
  while (index < text.length) {
    const length = utf8Length(text, index);
    if (bytes + length > limit) break;
    bytes += length;
    index += length === 4 ? 2 : 1;
  }
  return { text: text.slice(0, index), bytes };
}

function boundedStreamCapture(): StreamCapture {
  const parts: string[] = [];
  let bytes = 0;
  let truncated = false;
  return {
    append(text: string): void {
      if (truncated || text.length === 0) return;
      const prefix = utf8Prefix(text, outcomeCaptureBytes - bytes);
      if (prefix.text.length > 0) parts.push(prefix.text);
      bytes += prefix.bytes;
      if (prefix.text.length !== text.length) truncated = true;
    },
    text: (): string => parts.join(""),
    truncated: (): boolean => truncated,
  };
}

function captureOutputWrites(deps: RunClientDependencies): OutputCapture {
  const stdout = boundedStreamCapture();
  const stderr = boundedStreamCapture();
  return {
    sinks: {
      writeStdout: (text: string): void => {
        deps.writeStdout(text);
        stdout.append(text);
      },
      writeStderr: (text: string): void => {
        deps.writeStderr(text);
        stderr.append(text);
      },
    },
    outcome: (
      rc: number,
      deferReason: DeferReason | undefined,
      extra: OutcomeExtra = {},
    ): RunClientOutcome => ({
      rc,
      deferReason,
      ...(extra.deferRefusal === undefined ? {} : { deferRefusal: extra.deferRefusal }),
      stdout: stdout.text(),
      stderr: stderr.text(),
      stdoutTruncated: stdout.truncated(),
      stderrTruncated: stderr.truncated(),
      ...(extra.export === undefined ? {} : { export: extra.export }),
    }),
  };
}

/** Sanitize first: stripping a sequence can expose a marker prefix at the start of a line. */
function neutralizeOutput(text: string): string {
  return neutralizeChildText(createTerminalSanitizer().write(text));
}

function markerSuffix(emittedStderr: string, marker: string): string {
  const separator = emittedStderr.length > 0 && !emittedStderr.endsWith("\n") ? "\n" : "";
  return separator + marker + "\n";
}

/** The separator depends on the stderr actually written: sanitizing can drop a final LF with an unterminated sequence. */
function writeOutput(
  deps: RunClientDependencies,
  stdout: string,
  stderr: string,
  marker?: string,
): void {
  if (stdout.length > 0) deps.writeStdout(neutralizeOutput(stdout));
  const emitted = neutralizeOutput(stderr);
  const suffix = marker === undefined ? "" : markerSuffix(emitted, marker);
  if (emitted.length > 0 || suffix.length > 0) deps.writeStderr(emitted + suffix);
}

function failureReason(error: unknown): DeferReason {
  const typed = error instanceof DeferError ? error : undefined;
  return (
    typed?.reason ?? (error instanceof ContractMismatchError ? "ContractMismatch" : "client_error")
  );
}

function reportFailure(error: unknown, deps: RunClientDependencies): 75 {
  const typed = error instanceof DeferError ? error : undefined;
  const reason = failureReason(error);
  try {
    writeOutput(
      deps,
      typed?.output.stdout ?? "",
      typed?.output.stderr ?? "",
      formatDeferMarker(reason),
    );
  } catch {
    try {
      deps.writeStderr(formatDeferMarker("client_error") + "\n");
    } catch {
      // Even a broken output sink cannot turn a client failure into a check failure.
    }
  }
  return 75;
}

function classify(error: unknown, fallback: DeferReason): DeferError | ContractMismatchError {
  if (error instanceof DeferError || error instanceof ContractMismatchError) return error;
  return new DeferError(fallback);
}

function parseReply<T>(decode: () => T): T {
  try {
    return decode();
  } catch (error: unknown) {
    throw classify(error, "transport");
  }
}

async function establish(grant: ClientGrant, deps: RunClientDependencies): Promise<DataClient> {
  try {
    return await deps.connect(grant);
  } catch (error: unknown) {
    throw classify(error, "ssh");
  }
}

async function discover(data: DataClient, token: string): Promise<ReturnType<typeof parseHello>> {
  const request = HelloRequestSchema.parse({ verb: "hello", execToken: token, args: {} });
  try {
    return parseHello(await data.hello(request));
  } catch (error: unknown) {
    throw classify(error, "transport");
  }
}

/** Signal is optional. Forward SIGTERM only when advertised and granted. Release terminates the lease either way. */
function requireVerbs(
  advertised: readonly DataPlaneVerb[],
  granted: readonly DataPlaneVerb[],
  lockfile: boolean,
): boolean {
  const required: DataPlaneVerb[] = ["sync-plan", "sync-apply", "exec"];
  if (lockfile) required.push("prepare");
  if (required.some((verb) => !advertised.includes(verb) || !granted.includes(verb)))
    throw new DeferError("client_error");
  return advertised.includes("signal") && granted.includes("signal");
}

async function syncWorkspace(
  data: DataClient,
  token: () => string,
  snapshot: LocalClient["snapshot"],
): Promise<void> {
  const request = SyncPlanRequestSchema.parse({
    verb: "sync-plan",
    execToken: token(),
    args: { manifest: [...snapshot.manifest] },
  });
  const reply = await data.syncPlan(request);
  const plan = parseReply(() => SyncPlanResponseSchema.parse(reply));
  const entries = new KeyedMap(snapshot.entries.map((entry) => [entry.path, entry] as const));
  const archive = prepareArchive(
    plan.need.map((path) => {
      const entry = entries.get(path);
      if (entry === undefined) throw new DeferError("transport");
      return entry;
    }),
  );
  await data.syncApply(
    SyncApplyRequestSchema.parse({
      verb: "sync-apply",
      execToken: token(),
      args: { planId: plan.planId, bytes: archive.bytes },
    }),
    archive.stream(),
  );
}

async function prepareDependencies(
  data: DataClient,
  token: string,
  snapshot: LocalClient["snapshot"],
): Promise<PrepareResponse | undefined> {
  if (snapshot.lockfile === undefined) return;
  const reply = await data.prepare(
    PrepareRequestSchema.parse({
      verb: "prepare",
      execToken: token,
      args: {
        lockfileDigest: snapshot.lockfile.digest,
        bun: snapshot.bunVersion,
        gitContext: null,
      },
    }),
  );
  return parseReply(() => PrepareResponseSchema.parse(reply));
}

function signalForwarder(
  data: DataClient,
  token: () => string,
  enabled: boolean,
): { forward(execId: string): void; settle(): Promise<void> } {
  const pending = new Set<Promise<void>>();
  let active = true;
  const send = async (execId: string): Promise<void> => {
    await data.signal(
      SignalRequestSchema.parse({
        verb: "signal",
        execToken: token(),
        args: { execId, sig: "SIGTERM" },
      }),
    );
  };
  return {
    forward(execId: string): void {
      if (!enabled || !active) return;
      const task = send(execId).catch(() => undefined);
      pending.add(task);
      void task.then(() => pending.delete(task));
    },
    async settle(): Promise<void> {
      active = false;
      await Promise.all(pending);
    },
  };
}

type SigtermWatch = {
  /** Rejects with `client_error` on a SIGTERM after exec returned. */
  readonly interrupted: Promise<never>;
  /** Stop forwarding to the finished exec and wait for the sends already made. */
  readonly execDone: () => Promise<void>;
  readonly stop: () => Promise<void>;
};

/**
 * One handler covers exec and the export step after it: while registered it replaces the default
 * SIGTERM exit, so the run still reaches release however long the export read takes.
 */
function watchSigterm(
  deps: RunClientDependencies,
  signals: ReturnType<typeof signalForwarder>,
  execId: string,
): SigtermWatch {
  const interrupted = Promise.withResolvers<never>();
  // A run without an export step never reads it.
  interrupted.promise.catch(() => undefined);
  let executing = true;
  const unregister = deps.onSigterm(() => {
    if (executing) signals.forward(execId);
    else interrupted.reject(new DeferError("client_error"));
  });
  return {
    interrupted: interrupted.promise,
    execDone: async (): Promise<void> => {
      executing = false;
      await signals.settle();
    },
    stop: async (): Promise<void> => {
      try {
        await unregister();
      } catch {
        // Local cleanup must not replace a final result.
      }
      await signals.settle();
    },
  };
}

async function execCommand(
  data: DataClient,
  token: () => string,
  options: ClientOptions,
  local: LocalClient,
  grant: ClientGrant,
  execId: string,
): Promise<Awaited<ReturnType<DataClient["exec"]>> & { timeoutS: number }> {
  const exec = buildCliExec(
    options.checkClass,
    {
      verb: "exec",
      execToken: token(),
      args: {
        argv: options.argv,
        cwd: options.cwd,
        env: { ...local.allowlistedExecEnv },
        stdin: null,
        execId,
        timeoutS: grant.limits.timeoutS,
        outputMaxBytes: grant.limits.outputMaxBytes,
      },
    },
    grant.limits.timeoutS,
    options.timeoutS,
  );
  const result = await data.exec(exec);
  if (
    !Number.isInteger(result.rc) ||
    result.rc < 0 ||
    result.rc > 255 ||
    (result.timedOut && result.rc !== 124)
  ) {
    throw new DeferError("transport", { stdout: result.stdout, stderr: result.stderr });
  }
  return { ...result, timeoutS: exec.args.timeoutS };
}

function writeCacheMarker(
  deps: RunClientDependencies,
  prepared: PrepareResponse | undefined,
): void {
  if (prepared === undefined) return;
  try {
    deps.writeStderr(markerSuffix("", `llamactl sandbox: CACHE_HIT ${prepared.hit ? "1" : "0"}`));
  } catch {
    // Informational evidence cannot replace the exec result.
  }
}

type ExecStep = {
  readonly options: ClientOptions;
  readonly localClient: LocalClient;
  readonly grant: ClientGrant;
  readonly canSignal: boolean;
  readonly prepared: PrepareResponse | undefined;
  /** Called once exec has an authoritative rc, before the export step can fail. */
  readonly executed: (rc: number) => void;
};

/** Exec, then the opted-in export step, with SIGTERM handled throughout both. */
async function execAndExport(
  data: DataClient,
  token: () => string,
  step: ExecStep,
  deps: RunClientDependencies,
): Promise<RunResult & { readonly exec: Awaited<ReturnType<typeof execCommand>> }> {
  const execId = deps.randomExecId();
  const sigterm = watchSigterm(deps, signalForwarder(data, token, step.canSignal), execId);
  try {
    const result = await execCommand(
      data,
      token,
      step.options,
      step.localClient,
      step.grant,
      execId,
    );
    step.executed(result.rc);
    await sigterm.execDone();
    // Written before export, so a run that defers on a failed export still reports the cache evidence.
    writeCacheMarker(deps, step.prepared);
    // Any rc, a timeout included, exports: the outputs of a failed check are its evidence.
    // Renewal runs until release, so a long read keeps the lease alive.
    const exported =
      deps.export === undefined
        ? undefined
        : await exportResults(
            { data, token, outputs: deps.export.outputs, interrupted: sigterm.interrupted },
            result,
          );
    return exported === undefined
      ? { rc: result.rc, exec: result }
      : { rc: result.rc, export: exported, exec: result };
  } finally {
    await sigterm.stop();
  }
}

async function runWithLease(
  grant: ClientGrant,
  options: ClientOptions,
  local: LocalClient,
  deps: RunClientDependencies,
): Promise<RunResult> {
  let renewal: ReturnType<typeof startRenewing> | undefined;
  let outcome: LeaseOutcome | undefined;
  try {
    const claims = decodeExecToken(grant.execToken);
    if (claims?.client !== local.client) throw new DeferError("transport");
    const active = startRenewing(grant, claims, mapCliClass(options.checkClass).ttlS, deps);
    renewal = active;
    const data = await establish(grant, deps);
    const hello = await discover(data, active.token());
    const canSignal = requireVerbs(
      hello.verbs,
      claims.verbs,
      local.snapshot.lockfile !== undefined,
    );
    requireExportVerbs(deps, hello.verbs, claims.verbs);
    await syncWorkspace(data, active.token, local.snapshot);
    const prepared = await prepareDependencies(data, active.token(), local.snapshot);
    const { exec: result, ...ran } = await execAndExport(
      data,
      active.token,
      {
        options,
        localClient: local,
        grant,
        canSignal,
        prepared,
        executed: (rc) => {
          outcome = { rc, stage: "exec" };
        },
      },
      deps,
    );
    writeOutput(
      deps,
      result.stdout,
      result.stderr,
      result.timedOut ? formatTimeoutMarker(options.argv, result.timeoutS) : undefined,
    );
    return ran;
  } finally {
    renewal?.stop();
    try {
      await deps.control.release(ReleaseRequestSchema.parse({ leaseId: grant.leaseId, outcome }));
    } catch {
      // A failed release leaves the final CLI outcome unchanged.
    }
  }
}

async function run(options: ClientOptions, deps: RunClientDependencies): Promise<RunResult> {
  const policyReason = deps.deferPolicy?.(options.argv);
  if (policyReason !== undefined) throw new DeferError(policyReason);
  if (deps.disabled) throw new DeferError("disabled");
  const local = await deps.readLocal(options.worktree);
  if (local.disabled) throw new DeferError("disabled");
  if (!local.allowlisted) throw new DeferError("repo_not_allowed");
  const { bunVersion, lockfile } = local.snapshot;
  if (lockfile !== undefined && bunVersion === undefined) throw new DeferError("client_error");
  const request = buildCliAcquire(options.checkClass, {
    client: local.client,
    tag: options.tag,
    requirements: {
      ...(local.repoKey === "" ? {} : { repoKey: local.repoKey }),
      ...(bunVersion === undefined ? {} : { bun: bunVersion }),
    },
    ...(deps.export === undefined ? {} : { outputs: deps.export.outputs }),
  });
  const reply = await deps.control.acquire(request);
  const acquired = parseReply(() => AcquireResponseSchema.parse(reply));
  if (!acquired.ok) throw new DeferError(acquired.reason);
  return await runWithLease(acquired, options, local, deps);
}

/**
 * Execute one embedder-selected candidate while copying the bounded sink payloads into the result.
 * The embedder's candidate loop must not write cache markers.
 */
export async function runClientOutcome(
  argv: readonly string[],
  deps: RunClientDependencies,
): Promise<RunClientOutcome> {
  const capture = captureOutputWrites(deps);
  let capturedDeps = deps;
  try {
    capturedDeps = { ...deps, ...capture.sinks };
    const options = parseClientOptions(argv);
    if (options === undefined) return capture.outcome(64, undefined);
    const result = await run(options, capturedDeps);
    return capture.outcome(result.rc, undefined, { export: result.export });
  } catch (error: unknown) {
    const deferReason = failureReason(error);
    const deferRefusal = error instanceof DeferError ? error.refusal : undefined;
    return capture.outcome(reportFailure(error, capturedDeps), deferReason, { deferRefusal });
  }
}

/** Execute one embedder-selected candidate; the embedder's candidate loop must not write cache markers. */
export async function runClient(
  argv: readonly string[],
  deps: RunClientDependencies,
): Promise<number> {
  return (await runClientOutcome(argv, deps)).rc;
}
