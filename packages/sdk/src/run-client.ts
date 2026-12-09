import {
  DeferReasonSchema,
  formatDeferMarker,
  formatTimeoutMarker,
  neutralizeChildLine,
} from "@cell/contract";

import type { CheckClass } from "./exit.js";

import { ContractMismatchError } from "./version.js";
import { mapCliClass, parseHello } from "./wire.js";

export type ClientSnapshotEntry = { readonly path: string; readonly payload: unknown };

export type ClientOptions = {
  worktree: string;
  cwd: string;
  checkClass: CheckClass;
  tag: string;
  command: readonly [string, ...string[]];
  timeoutS?: number;
};

export type ClientSnapshot = {
  readonly manifest: unknown;
  readonly entries: readonly ClientSnapshotEntry[];
  readonly lockfile?: { readonly digest: string };
  readonly bunVersion?: string;
};

export type ClientGrant = {
  readonly leaseId: string;
  readonly execToken: string;
  readonly expiresAt: number;
  readonly tokenIssuedAt: number;
  readonly tokenExpiresAt: number;
  readonly limits: { readonly timeoutS: number; readonly outputMaxBytes: number };
};

export type ClientRunResult = {
  readonly rc: number;
  readonly timedOut: boolean;
  readonly stdout: string;
  readonly stderr: string;
};

export interface ClientControlTransport {
  acquire(input: {
    readonly client: string;
    readonly tag: string;
    readonly repoKey: string;
    readonly kind: "check" | "build";
    readonly class: "check-m" | "build-m";
    readonly ttlS: number;
    readonly priority: 2 | 3;
    readonly preemptible: true;
    readonly waitMs: number;
    readonly bunVersion?: string;
  }): Promise<ClientGrant | { readonly refusal: string }>;
  release(
    leaseId: string,
    outcome?: { readonly rc: number; readonly stage: "exec" },
  ): Promise<void>;
  renew(
    leaseId: string,
    ttlS: number,
  ): Promise<{
    readonly execToken: string;
    readonly expiresAt: number;
    readonly tokenIssuedAt: number;
    readonly tokenExpiresAt: number;
  }>;
}

export interface ClientDataTransport {
  hello(execToken: string): Promise<string>;
  syncPlan(
    execToken: string,
    manifest: unknown,
  ): Promise<{ readonly planId: string; readonly need: readonly string[] }>;
  syncApply(
    execToken: string,
    planId: string,
    entries: readonly ClientSnapshotEntry[],
  ): Promise<void>;
  prepare(execToken: string, digest: string, bunVersion: string): Promise<void>;
  exec(
    execToken: string,
    input: {
      readonly cwd: string;
      readonly argv: readonly [string, ...string[]];
      readonly env: Readonly<Record<string, string>>;
      readonly stdin: null;
      readonly timeoutS: number;
      readonly outputMaxBytes: number;
      readonly execId: string;
    },
  ): Promise<ClientRunResult>;
  signal?(execToken: string, execId: string, signal: "SIGTERM"): Promise<void>;
}

export interface RunClientDependencies {
  readonly control: ClientControlTransport;
  readonly connect: (grant: ClientGrant) => Promise<ClientDataTransport>;
  readonly readLocal: (worktree: string) => Promise<{
    readonly client: string;
    readonly repoKey: string;
    readonly allowlisted: boolean;
    readonly disabled: boolean;
    readonly environment: Readonly<Record<string, string>>;
    readonly snapshot: ClientSnapshot;
  }>;
  readonly disabled: boolean;
  readonly now: () => number;
  readonly sleep: (milliseconds: number, active: () => boolean) => Promise<boolean>;
  readonly randomExecId: () => string;
  readonly writeStdout: (text: string) => void;
  readonly writeStderr: (text: string) => void;
  readonly onSignal: (handler: () => void) => () => void;
}

type ParseResult = { readonly options: ClientOptions } | { readonly usage: true };

function optionValue(
  argv: readonly string[],
  state: { index: number },
  name: string,
): string | undefined {
  if (argv[state.index++] !== name) return undefined;
  return argv[state.index++];
}

function parse(argv: readonly string[]): ParseResult {
  const state = { index: 0 };
  if (argv[state.index++] !== "run") return { usage: true };
  const values = new Map<string, string>();
  for (const name of ["--worktree", "--cwd", "--class", "--local", "--shadow"]) {
    const value = optionValue(argv, state, name);
    if (value === undefined) return { usage: true };
    values.set(name, value);
  }
  let timeoutS: number | undefined;
  if (argv[state.index] === "--timeout") {
    state.index += 1;
    const raw = argv[state.index++];
    if (raw === undefined || !/^[1-9][0-9]*$/.test(raw)) return { usage: true };
    timeoutS = Number(raw);
    if (!Number.isSafeInteger(timeoutS)) return { usage: true };
  }
  const tag = optionValue(argv, state, "--tag");
  if (argv[state.index++] !== "--" || tag === undefined) return { usage: true };
  const command = argv.slice(state.index);
  const worktree = values.get("--worktree");
  const cwd = values.get("--cwd");
  const checkClass = values.get("--class");
  if (
    worktree === undefined ||
    cwd === undefined ||
    !["test", "typecheck", "lint", "build"].includes(checkClass ?? "") ||
    values.get("--local") !== "defer" ||
    values.get("--shadow") !== "never" ||
    command.length === 0 ||
    command[0] === undefined ||
    command[0].length === 0
  )
    return { usage: true };
  return {
    options: {
      worktree,
      cwd,
      checkClass: checkClass as CheckClass,
      tag,
      command: command as [string, ...string[]],
      ...(timeoutS === undefined ? {} : { timeoutS }),
    },
  };
}

function defer(reason: string, deps: RunClientDependencies): 75 {
  const parsed = DeferReasonSchema.safeParse(reason);
  try {
    deps.writeStderr(`${formatDeferMarker(parsed.success ? parsed.data : "client_error")}\n`);
  } catch {
    return 75;
  }
  return 75;
}

function neutralizeOutput(text: string): string {
  return text.replaceAll(/[^\n]*\n|[^\n]+$/g, (line) => {
    const terminated = line.endsWith("\n");
    const content = terminated ? line.slice(0, -1) : line;
    return `${neutralizeChildLine(content)}${terminated ? "\n" : ""}`;
  });
}

function hexId(value: string): boolean {
  return /^[0-9a-f]{32}$/.test(value);
}

function isProjectBuild(options: ClientOptions): boolean {
  return (
    options.checkClass === "build" &&
    ((options.command[0] === "tsc" && options.command[1] === "-b") ||
      (options.command[0] === "bun" && options.command[1] === "tsc" && options.command[2] === "-b"))
  );
}

type ReadyClient = {
  readonly grant: ClientGrant;
  readonly snapshot: ClientSnapshot;
  readonly mapping: ReturnType<typeof mapCliClass>;
  readonly environment: Readonly<Record<string, string>>;
};

function supportsClientVerbs(verbs: readonly string[], snapshot: ClientSnapshot): boolean {
  return (
    verbs.includes("sync-plan") &&
    verbs.includes("sync-apply") &&
    verbs.includes("exec") &&
    (snapshot.lockfile === undefined || verbs.includes("prepare"))
  );
}

function finishResult(
  result: ClientRunResult,
  options: ClientOptions,
  timeoutS: number,
  signalReceived: boolean,
  deps: RunClientDependencies,
): number {
  if (result.stdout.length > 0) deps.writeStdout(neutralizeOutput(result.stdout));
  if (result.stderr.length > 0) deps.writeStderr(neutralizeOutput(result.stderr));
  if (result.timedOut) {
    if (result.stderr.length > 0 && !result.stderr.endsWith("\n")) deps.writeStderr("\n");
    deps.writeStderr(`${formatTimeoutMarker(options.command, timeoutS)}\n`);
    return 124;
  }
  if (signalReceived) return defer("client_error", deps);
  return result.rc;
}

function tokenDeadline(tokenIssuedAt: number, tokenExpiresAt: number, expiresAt: number): number {
  if (tokenExpiresAt !== Math.min(expiresAt, tokenIssuedAt + 900))
    throw new TypeError("Invalid lease token");
  return Math.min(expiresAt, tokenExpiresAt);
}

function renewWhileActive(
  grant: ClientGrant,
  ttlS: number,
  deps: RunClientDependencies,
): { token(): string; stop(): void } {
  const state = { active: true };
  let currentToken = grant.execToken;
  let deadline = tokenDeadline(grant.tokenIssuedAt, grant.tokenExpiresAt, grant.expiresAt);
  const renew = async (): Promise<void> => {
    while (state.active) {
      const delay = Math.max(0, (deadline - ttlS / 3 - deps.now()) * 1000);
      const elapsed = await deps.sleep(delay, () => state.active);
      if (!elapsed) return;
      const previousDeadline = deadline;
      const next = await deps.control.renew(grant.leaseId, ttlS);
      const nextDeadline = tokenDeadline(next.tokenIssuedAt, next.tokenExpiresAt, next.expiresAt);
      if (nextDeadline <= previousDeadline) return;
      currentToken = next.execToken;
      deadline = nextDeadline;
    }
  };
  void renew().catch(() => undefined);
  return {
    token: () => currentToken,
    stop: (): void => {
      state.active = false;
    },
  };
}

async function prepare(
  options: ClientOptions,
  deps: RunClientDependencies,
): Promise<ReadyClient | number> {
  if (deps.disabled) return defer("disabled", deps);
  const local = await deps.readLocal(options.worktree);
  if (local.disabled) return defer("disabled", deps);
  if (!local.allowlisted) return defer("repo_not_allowed", deps);
  const snapshot = local.snapshot;
  if (snapshot.lockfile !== undefined && snapshot.bunVersion === undefined)
    return defer("client_error", deps);
  if (isProjectBuild(options)) return defer("toolchain_unsupported", deps);
  const mapping = mapCliClass(options.checkClass, options.timeoutS);
  const acquired = await deps.control.acquire({
    client: local.client,
    tag: options.tag,
    repoKey: local.repoKey,
    kind: mapping.kind,
    class: mapping.class,
    ttlS: mapping.ttlS,
    priority: mapping.priority,
    preemptible: true,
    waitMs: mapping.waitMs,
    ...(snapshot.bunVersion === undefined ? {} : { bunVersion: snapshot.bunVersion }),
  });
  if ("refusal" in acquired) return defer(acquired.refusal, deps);
  return { grant: acquired, snapshot, mapping, environment: local.environment };
}

async function run(options: ClientOptions, deps: RunClientDependencies): Promise<number> {
  const ready = await prepare(options, deps);
  if (typeof ready === "number") return ready;
  const { grant, snapshot, mapping, environment } = ready;
  let renewal: ReturnType<typeof renewWhileActive> | undefined;
  let outcome: { rc: number; stage: "exec" } | undefined;
  const signalState = { received: false };
  let signalTask: Promise<void> | undefined;
  let unregister = (): void => undefined;
  try {
    const activeRenewal = renewWhileActive(grant, mapping.ttlS, deps);
    renewal = activeRenewal;
    const data = await deps.connect(grant);
    const hello = await data.hello(activeRenewal.token());
    // parseHello checks the version before strict payload validation.
    const parsed = parseHello(hello);
    if (!supportsClientVerbs(parsed.verbs, snapshot)) return defer("ContractMismatch", deps);
    const plan = await data.syncPlan(activeRenewal.token(), snapshot.manifest);
    const requested = new Set(plan.need);
    await data.syncApply(
      activeRenewal.token(),
      plan.planId,
      snapshot.entries.filter((entry) => requested.has(entry.path)),
    );
    if (snapshot.lockfile !== undefined && snapshot.bunVersion !== undefined)
      await data.prepare(activeRenewal.token(), snapshot.lockfile.digest, snapshot.bunVersion);
    const execId = deps.randomExecId();
    if (!hexId(execId)) throw new TypeError("Invalid execution ID");
    unregister = deps.onSignal(() => {
      signalState.received = true;
      signalTask = data.signal?.(activeRenewal.token(), execId, "SIGTERM");
    });
    const result = await data.exec(activeRenewal.token(), {
      cwd: options.cwd,
      argv: options.command,
      env: environment,
      stdin: null,
      timeoutS: Math.min(mapping.timeoutS, grant.limits.timeoutS),
      outputMaxBytes: grant.limits.outputMaxBytes,
      execId,
    });
    outcome = { rc: result.rc, stage: "exec" };
    if (signalTask !== undefined) await signalTask;
    return finishResult(
      result,
      options,
      Math.min(mapping.timeoutS, grant.limits.timeoutS),
      signalState.received,
      deps,
    );
  } finally {
    renewal?.stop();
    try {
      unregister();
    } finally {
      await deps.control.release(grant.leaseId, outcome);
    }
  }
}

/** Execute the v1 client CLI through injected local and transport capabilities. */
export async function runClient(
  argv: readonly string[],
  deps: RunClientDependencies,
): Promise<number> {
  try {
    const parsed = parse(argv);
    if ("usage" in parsed) return 64;
    return await run(parsed.options, deps);
  } catch (error: unknown) {
    if (error instanceof ContractMismatchError) return defer("ContractMismatch", deps);
    return defer("client_error", deps);
  }
}
