import type { DataPlaneVerb, SandboxExecClaimsV1 } from "@cell/contract";

import { type JsonFinding, JsonReader, type JsonReaderOptions } from "@cell/contract/untrusted";

import { mintExecToken } from "../src/credentials.js";
import {
  type DataPlaneDependencies,
  type DataPlaneLease,
  type DataPlaneOperation,
  type DataPlaneVerbHandlers,
  handleDataPlane,
} from "../src/data-plane/index.js";

export const key = new Uint8Array(32).fill(7);
export const claims = {
  aud: "cell:sandbox-exec",
  v: 1,
  leaseId: "a".repeat(32),
  node: "node-a",
  client: "client-a",
  kind: "check",
  class: "small",
  workspaceKey: "workspace-a",
  iat: 1000,
  exp: 1200,
  verbs: [
    "hello",
    "version",
    "probe",
    "sync-plan",
    "sync-apply",
    "prepare",
    "exec",
    "run",
    "signal",
    "gc",
  ],
} satisfies SandboxExecClaimsV1;

export const lease = {
  id: claims.leaseId,
  client: claims.client,
  node: claims.node,
  kind: claims.kind,
  classId: claims.class,
  workspaceKey: claims.workspaceKey,
  expiresAt: claims.exp,
  state: "active",
  liveVerbs: claims.verbs,
  implementedVerbs: claims.verbs,
  flavour: "linux-container",
  root: "/workspace",
  limits: { timeoutS: 5, outputMaxBytes: 1024 },
  toolchains: { bun: ["1.4.3"] },
  canServe: true,
} satisfies DataPlaneLease;

export const execArgs = {
  execId: "invocation-a",
  argv: ["check"],
  cwd: ".",
  env: {},
  timeoutS: 1,
  outputMaxBytes: 64,
  stdin: null,
};
export const prepareArgs = { lockfileDigest: "a".repeat(64), bun: "1.4.3", gitContext: null };
export const encode = (value: string): Uint8Array => new TextEncoder().encode(value);

/** What a reader finds in a whole text without building any of it. */
export function jsonFinding(
  json: Uint8Array,
  limits: Pick<JsonReaderOptions, "values" | "depth">,
): JsonFinding {
  const reader = new JsonReader(json, {
    ...limits,
    mode: "check",
    names: [],
    toText: (bytes, start, end): string => Buffer.from(bytes.subarray(start, end)).toString(),
  });
  return reader.step(Infinity) ?? "refused";
}

export function token(overrides: Partial<SandboxExecClaimsV1> = {}): string {
  const value = { ...claims, ...overrides };
  return mintExecToken({ key, claims: value, leaseExpiresAt: value.exp });
}

export function line(verb: DataPlaneVerb, args: unknown = {}, execToken = token()): string {
  return `${JSON.stringify({ verb, args, execToken })}\n`;
}

type Options = {
  chunks: readonly Uint8Array[];
  command: string;
  clientId?: string;
  record?: DataPlaneLease | null;
  node?: string;
  now?: number;
  admissionNow?: number;
  admissionRecord?: DataPlaneLease;
  maintenance?: boolean;
  ready?: boolean;
  busy?: boolean;
  plans?: readonly string[];
  suppliedMemory?: number;
  execIds?: Map<string, Set<string>>;
  bodyBudgetBytes?: number;
  bodyBudgetPerClientBytes?: number;
  bodyMinBytesPerSecond?: number;
  bodyRateGraceMs?: number;
  readDeadlineMs?: number;
  onPull?: (count: number) => void;
  onCancel?: () => void;
  eofAfterMs?: number;
  eofWhen?: Promise<unknown>;
  limits?: Pick<
    DataPlaneDependencies,
    "maxRequestsPerClient" | "maxRequestsPerLease" | "headerBudgetPerClientBytes"
  >;
  begin?: DataPlaneDependencies["leaseStore"]["begin"];
  handlers?: Partial<DataPlaneVerbHandlers>;
  execTimings?: DataPlaneDependencies["execTimings"];
};

export type ExchangeResult = {
  sshExit: number;
  stdout: string;
  stderr: string;
  calls: string[];
  pulls: number;
};

function conflicts(options: Options, operation: DataPlaneOperation): boolean {
  return (
    (operation.requiresReadyWorkspace && options.ready === false) ||
    (operation.exclusive && options.busy === true)
  );
}

function recordingHandlers(options: Options, calls: string[]): DataPlaneVerbHandlers {
  return {
    async structured(request, ctx): ReturnType<DataPlaneVerbHandlers["structured"]> {
      calls.push(`handle ${request.verb}`);
      if (options.handlers?.structured !== undefined)
        return await options.handlers.structured(request, ctx);
      return { ok: false, error: { code: "reject", sshExit: 65, message: "Policy refused" } };
    },
    async signal(request, ctx): ReturnType<DataPlaneVerbHandlers["signal"]> {
      calls.push("handle signal");
      if (options.handlers?.signal !== undefined)
        return await options.handlers.signal(request, ctx);
      return { ok: false, error: { code: "reject", sshExit: 65, message: "Policy refused" } };
    },
    async exec(request, ctx): ReturnType<DataPlaneVerbHandlers["exec"]> {
      calls.push(`handle ${request.verb}`);
      if (options.handlers?.exec !== undefined) return await options.handlers.exec(request, ctx);
      return {
        ok: false,
        error: { code: "reject", sshExit: 65, message: "Policy refused" },
        outputLimited: false,
      };
    },
  };
}

export async function exchange(options: Options): Promise<ExchangeResult> {
  const calls: string[] = [];
  const stdout: Uint8Array[] = [];
  const stderr: Uint8Array[] = [];
  const chunks = options.chunks.values();
  let pulls = 0;
  let admitting = false;
  let eofTimer: ReturnType<typeof setTimeout> | undefined;
  const stdin = new ReadableStream<Uint8Array>(
    {
      async pull(controller): Promise<void> {
        pulls++;
        options.onPull?.(pulls);
        const item = chunks.next();
        if (item.done === true) await options.eofWhen;
        if (item.done !== true) controller.enqueue(item.value);
        else if (options.eofAfterMs === undefined) controller.close();
        else
          eofTimer = setTimeout(() => {
            controller.close();
          }, options.eofAfterMs);
      },
      cancel(): void {
        clearTimeout(eofTimer);
        options.onCancel?.();
      },
    },
    { highWaterMark: 0 },
  );
  const execIds = options.execIds ?? new Map<string, Set<string>>();
  const deps: DataPlaneDependencies = {
    ...(options.readDeadlineMs === undefined ? {} : { readDeadlineMs: options.readDeadlineMs }),
    ...(options.bodyBudgetBytes === undefined ? {} : { bodyBudgetBytes: options.bodyBudgetBytes }),
    ...(options.bodyBudgetPerClientBytes === undefined
      ? {}
      : { bodyBudgetPerClientBytes: options.bodyBudgetPerClientBytes }),
    ...(options.bodyMinBytesPerSecond === undefined
      ? {}
      : { bodyMinBytesPerSecond: options.bodyMinBytesPerSecond }),
    ...(options.bodyRateGraceMs === undefined ? {} : { bodyRateGraceMs: options.bodyRateGraceMs }),
    ...(options.execTimings === undefined ? {} : { execTimings: options.execTimings }),
    ...options.limits,
    node: options.node ?? claims.node,
    execTokenKey: key,
    now(): number {
      calls.push("clock");
      if (admitting && options.admissionNow !== undefined) return options.admissionNow;
      return options.now ?? 1000;
    },
    hasMaintenanceGrant(client) {
      calls.push(`maintenance ${client}`);
      return options.maintenance ?? false;
    },
    leaseStore: {
      lookup(id): DataPlaneLease | undefined {
        calls.push(`lookup ${id}`);
        return options.record === null ? undefined : (options.record ?? lease);
      },
      precheck(operation, planId): ReturnType<DataPlaneDependencies["leaseStore"]["precheck"]> {
        calls.push("precheck");
        if (conflicts(options, operation)) return "unavailable";
        return planId === undefined || options.plans === undefined || options.plans.includes(planId)
          ? undefined
          : "reject";
      },
      ...(options.suppliedMemory === undefined
        ? {}
        : { suppliedMemory: (): number => options.suppliedMemory ?? 0 }),
      begin(operation, check): ReturnType<DataPlaneDependencies["leaseStore"]["begin"]> {
        admitting = true;
        calls.push(
          `begin ${String(operation.requiresReadyWorkspace)} ${String(operation.exclusive)}`,
        );
        const current = options.admissionRecord ?? options.record ?? lease;
        const outcome = check(current);
        if (outcome !== undefined) return { ok: false, code: outcome };
        if (options.begin !== undefined) return options.begin(operation, check);
        if (conflicts(options, operation)) return { ok: false, code: "unavailable" };
        if (operation.execId !== undefined) {
          const used = execIds.get(operation.leaseId) ?? new Set<string>();
          if (used.has(operation.execId)) return { ok: false, code: "replay" };
          used.add(operation.execId);
          execIds.set(operation.leaseId, used);
        }
        return { ok: true, signal: new AbortController().signal, finish: () => undefined };
      },
    },
    handlers: recordingHandlers(options, calls),
  };
  const sshExit = await handleDataPlane({
    clientId: options.clientId ?? claims.client,
    originalCommand: options.command,
    stdin,
    stdout: (bytes) => stdout.push(bytes.slice()),
    stderr: (bytes) => stderr.push(bytes.slice()),
    deps,
  });
  return {
    sshExit,
    get stdout(): string {
      return Buffer.concat(stdout).toString();
    },
    get stderr(): string {
      return Buffer.concat(stderr).toString();
    },
    calls,
    pulls,
  };
}
