import type { AcquireRequest, AcquireResponse, SandboxClientClaimsV1 } from "@cell/contract";

import {
  type ControlEvent,
  type ControlPlane,
  type ControlPlaneDependencies,
  type ControlRequest,
  type ControlResult,
  createControlPlane,
} from "../src/index.js";
import { catalogue, options, request, Scheduler } from "./admission-fixtures.js";
import { temporaryDatabase } from "./fixtures.js";

const verbs: SandboxClientClaimsV1["verbs"] = [
  "sandbox.offer",
  "sandbox.acquire",
  "sandbox.renew",
  "sandbox.release",
  "sandbox.list",
  "sandbox.events",
];

export const acquireInput = { ...request, waitMs: 0 };
export const internal = {
  ok: false,
  error: { code: "INTERNAL_SERVER_ERROR", message: "Internal error" },
} as const;
export const unauthorized = {
  ok: false,
  error: { code: "UNAUTHORIZED", message: "Unauthorized" },
} as const;
export const operator = "operator-fixture";

type Fixture = {
  state: { now: number; calls: number; restarts: number; clockCalls: number };
  scheduler: Scheduler;
  deps: ControlPlaneDependencies;
  auth: (input: unknown, overrides?: Partial<SandboxClientClaimsV1>) => ControlRequest;
  started: string[];
  terminated: [string, string][];
};
type Setup = Fixture & { plane: ControlPlane; path: string } & AsyncDisposable;

export function fixture(databasePath: string): Fixture {
  const admission = options();
  const state = { now: 100, calls: 0, restarts: 0, clockCalls: 0 };
  const scheduler = new Scheduler();
  const issued = new Map<string, Uint8Array>();
  const started: string[] = [];
  const terminated: [string, string][] = [];
  const auth = (input: unknown, overrides: Partial<SandboxClientClaimsV1> = {}): ControlRequest => {
    const claims = {
      v: 1,
      iss: "issuer",
      aud: "cell:sandbox-control",
      node: "sample-node",
      client: "client",
      verbs,
      iat: 100,
      exp: 900,
      ...overrides,
    };
    const bearer = `fixture-${String(issued.size)}`;
    issued.set(bearer, new TextEncoder().encode(JSON.stringify(claims)));
    return { bearer, input };
  };
  const deps: ControlPlaneDependencies = {
    node: "sample-node",
    databasePath,
    epochSeconds: () => {
      state.clockCalls++;
      return state.now;
    },
    liveLeaseIds: () => {
      state.restarts++;
      return new Set();
    },
    admission: {
      gateInputs: admission.gateInputs,
      thresholds: admission.thresholds,
      priorityCap: (client) => admission.priorityCap(client),
      activeLeaseLimit: admission.activeLeaseLimit,
      catalogue,
      scheduler,
      pool: "control",
      poolTotals: { memGiB: 10, cpuQuotaPct: 100, slots: 1 },
      selectSlot: () => "slot",
    },
    controlKeys: [
      {
        issuer: "issuer",
        keyId: "fixture-key",
        algorithm: "EdDSA",
        clients: ["client", "other", "sample-client", "c"],
        nodes: ["sample-node", "other-node"],
      },
    ],
    verifier: {
      verify: ({ credential }) => {
        state.calls++;
        return Promise.resolve(issued.get(credential));
      },
    },
    decodeCredential: (bearer) => {
      const claimsBytes = issued.get(bearer);
      return claimsBytes === undefined ? undefined : { claimsBytes, keyId: "fixture-key" };
    },
    isOperator: (bearer) => bearer === operator,
    execTokenKey: new Uint8Array(32).fill(17),
    execVerbs: () => ["hello", "version", "exec", "run"],
    sshEndpoint: () => ({
      host: "sandbox.example.com",
      port: 22,
      user: "sandbox",
      hostKeyFingerprint: `SHA256:${"A".repeat(43)}`,
    }),
    hostReport: () => ({
      os: "linux",
      arch: "arm64",
      cpuCount: 8,
      host: { load1: 0, swapPct: 0, swapTrend: "steady", freeDiskGiB: 10, freeInodesPct: 100 },
      guard: { state: "open", probes: [] },
    }),
    units: {
      start: (lease) => {
        started.push(lease.leaseId);
        return Promise.resolve({ ok: true });
      },
      terminate: (id, reason) => {
        terminated.push([id, reason]);
        return Promise.resolve({ cleaned: true });
      },
    },
    pollMs: 5,
    eventPageSize: 1,
  };
  return { state, scheduler, deps, auth, started, terminated };
}

export function setup(change?: (config: Fixture) => void): Setup {
  const db = temporaryDatabase();
  try {
    const config = fixture(db.path);
    change?.(config);
    const plane = createControlPlane(config.deps);
    return {
      ...config,
      plane,
      path: db.path,
      async [Symbol.asyncDispose](): Promise<void> {
        await plane.close();
        db[Symbol.dispose]();
      },
    };
  } catch (error) {
    db[Symbol.dispose]();
    throw error;
  }
}

export function data<T>(result: ControlResult<T>): T {
  if (!result.ok) throw new Error(result.error.code);
  return result.data;
}

export async function acquire(
  { plane, auth }: Setup,
  input: AcquireRequest = acquireInput,
): Promise<Extract<AcquireResponse, { ok: true }>> {
  const grant = data(await plane.acquire(auth(input, { client: input.client })));
  if (!grant.ok) throw new Error(grant.reason);
  return grant;
}

export async function stream(
  { plane, auth }: Setup,
  input: unknown = {},
  signal = new AbortController().signal,
): Promise<AsyncIterator<ControlEvent, void, unknown>> {
  return data(await plane.events({ ...auth(input), signal }))[Symbol.asyncIterator]();
}
