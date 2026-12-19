import type { IsolationBackend } from "@cell/executor";

import { isOfferedKind } from "@cell/contract";

import type { AdmissionCatalogue } from "../admission-catalogue.js";
import type { NodeServiceDependencies } from "./types.js";

import { canProvision } from "./runtime-registry.js";

export type NotReadyReason =
  | "closed"
  | "draining"
  | "disabled"
  | "state-unavailable"
  | "backend-unavailable"
  | "backend-probe-running";
export type NodeHealth =
  | Readonly<{ live: true; ready: true }>
  | Readonly<{ live: true; ready: false; reason: Exclude<NotReadyReason, "closed"> }>
  | Readonly<{ live: false; ready: false; reason: "closed" }>;

export function provisionableBackend(
  backend: IsolationBackend | undefined,
): backend is IsolationBackend &
  Required<Pick<IsolationBackend, "createWorkspace" | "createLease">> {
  return backend?.createWorkspace !== undefined && backend.createLease !== undefined;
}

function offeredClasses(catalogue: AdmissionCatalogue): AdmissionCatalogue["classes"] {
  return catalogue.classes.filter(
    ({ kind, network }) => canProvision(kind) && isOfferedKind(kind) && network.runtime === "none",
  );
}

type ResolveBackend = NodeServiceDependencies["resolveBackend"];
type BackendArgs = Parameters<ResolveBackend>;
type OfferedBackends = ReadonlyMap<string, BackendArgs>;
type ResolvedBackends = ReadonlyMap<string, IsolationBackend | undefined>;
type StillOffered = (key: string) => boolean;

function backendKeys(catalogue: AdmissionCatalogue): OfferedBackends {
  const enabledFlavours = new Set(catalogue.flavours.map(({ flavour }) => flavour));
  const backends = offeredClasses(catalogue).flatMap(({ id, flavours }) =>
    flavours
      .filter((flavour) => enabledFlavours.has(flavour))
      .map((flavour): [string, BackendArgs] => [JSON.stringify([flavour, id]), [flavour, id]]),
  );
  return new Map(backends);
}

function resolveBackends(offered: OfferedBackends, resolve: ResolveBackend): ResolvedBackends {
  return new Map(
    [...offered].map(([key, args]): [string, IsolationBackend | undefined] => [
      key,
      resolve(...args),
    ]),
  );
}

const DEFAULT_PROBE_TTL_MS = 60_000;
const DEFAULT_PROBE_TIMEOUT_MS = 3_000;
const PROBE_GENERATION_DEADLINES = 5;

type ScheduleDeadline = (expire: () => void, ms: number) => () => void;
type ProbeOptions = {
  /** Freshness of a settled verdict; a negative verdict is also the retry backoff. */
  readonly probeTtlMs?: number;
  /** How long one readiness scrape waits. The backend probe itself is never cancelled. */
  readonly probeTimeoutMs?: number;
  readonly scheduleProbeDeadline?: ScheduleDeadline;
  readonly now?: () => number;
};

type ProbeVerdict = {
  readonly ready: boolean;
  readonly offerings: ReadonlySet<string>;
};
type PendingProbe = {
  readonly status: "pending";
  readonly offerings: Set<string>;
  readonly invalidated: Set<string>;
  readonly listeners: Set<() => void>;
  readonly startedAt: number;
  settlement: ProbeVerdict | undefined;
  deadlineConsumed: boolean;
};
type CachedProbe = {
  readonly status: "cached";
  readonly ready: boolean;
  readonly expiresAt: number;
  readonly offerings: Set<string>;
};
type ProbeState = PendingProbe | CachedProbe;

type OfferingProbe = {
  readonly key: string;
  readonly backend: IsolationBackend | undefined;
  readonly verdict: () => boolean | undefined;
  readonly inFlight: () => boolean;
  readonly deadlineConsumed: () => boolean;
  readonly consumeDeadline: () => void;
  readonly subscribe: (listener: () => void) => () => void;
};

function scheduleDeadline(expire: () => void, ms: number): () => void {
  const timer = setTimeout(expire, ms);
  return (): void => {
    clearTimeout(timer);
  };
}

async function runProbe(backend: IsolationBackend): Promise<boolean> {
  return provisionableBackend(backend) && (await backend.probe()).available;
}

function settleProbe(
  states: WeakMap<IsolationBackend, ProbeState>,
  backend: IsolationBackend,
  state: PendingProbe,
  ready: boolean,
  stillOffered: StillOffered,
  probeTtlMs: number,
  now: () => number,
): ReadonlySet<string> {
  if (states.get(backend) !== state) return new Set<string>();
  const current = new Set([...state.offerings].filter((offering) => stillOffered(offering)));
  if (current.size > 0) {
    states.set(backend, {
      status: "cached",
      ready,
      expiresAt: now() + probeTtlMs,
      offerings: new Set(current),
    });
  } else {
    states.delete(backend);
  }
  return current;
}

function finishProbe(
  states: WeakMap<IsolationBackend, ProbeState>,
  backend: IsolationBackend,
  state: PendingProbe,
  ready: boolean,
  stillOffered: StillOffered,
  probeTtlMs: number,
  now: () => number,
): void {
  const offerings = settleProbe(states, backend, state, ready, stillOffered, probeTtlMs, now);
  state.settlement = { ready, offerings };
  const listeners = [...state.listeners];
  state.listeners.clear();
  for (const listener of listeners) listener();
}

function beginProbe(
  states: WeakMap<IsolationBackend, ProbeState>,
  backend: IsolationBackend,
  key: string,
  stillOffered: StillOffered,
  probeTtlMs: number,
  now: () => number,
): PendingProbe {
  const state: PendingProbe = {
    status: "pending",
    offerings: new Set([key]),
    invalidated: new Set(),
    listeners: new Set(),
    startedAt: now(),
    settlement: undefined,
    deadlineConsumed: false,
  };
  states.set(backend, state);
  void runProbe(backend)
    .catch((): boolean => false)
    .then((ready): void => {
      finishProbe(states, backend, state, ready, stillOffered, probeTtlMs, now);
    });
  return state;
}

function immediateProbe(
  key: string,
  backend: IsolationBackend | undefined,
  ready: boolean,
): OfferingProbe {
  return {
    key,
    backend,
    verdict: () => ready,
    inFlight: () => false,
    deadlineConsumed: () => false,
    consumeDeadline: () => undefined,
    subscribe: () => () => undefined,
  };
}

function invalidateOffering(
  states: WeakMap<IsolationBackend, ProbeState>,
  backend: IsolationBackend,
  key: string,
): void {
  const state = states.get(backend);
  if (state?.status === "pending") {
    if (state.offerings.delete(key)) state.invalidated.add(key);
  } else if (state !== undefined) {
    state.offerings.delete(key);
  }
}

function reconcileOfferings(
  states: WeakMap<IsolationBackend, ProbeState>,
  seen: Map<string, IsolationBackend>,
  offered: ResolvedBackends,
): void {
  for (const [key, backend] of [...seen]) {
    if (offered.get(key) === backend) continue;
    invalidateOffering(states, backend, key);
    seen.delete(key);
  }
  for (const [key, backend] of offered) {
    if (provisionableBackend(backend)) seen.set(key, backend);
  }
}

function pendingVerdict(state: PendingProbe, key: string): boolean | undefined {
  if (!state.invalidated.has(key)) state.offerings.add(key);
  const settlement = state.settlement;
  if (settlement === undefined) return undefined;
  if (state.invalidated.has(key)) return false;
  return settlement.ready && settlement.offerings.has(key);
}

function subscribeProbe(state: PendingProbe, listener: () => void): () => void {
  state.listeners.add(listener);
  return (): void => {
    state.listeners.delete(listener);
  };
}

function pendingProbeView(
  key: string,
  backend: IsolationBackend,
  state: PendingProbe,
): OfferingProbe {
  return {
    key,
    backend,
    verdict: () => pendingVerdict(state, key),
    inFlight: () => state.settlement === undefined,
    deadlineConsumed: () => state.deadlineConsumed,
    consumeDeadline: (): void => {
      if (state.settlement === undefined) state.deadlineConsumed = true;
    },
    subscribe: (listener): (() => void) => subscribeProbe(state, listener),
  };
}

function probeView(
  states: WeakMap<IsolationBackend, ProbeState>,
  key: string,
  backend: IsolationBackend | undefined,
  stillOffered: StillOffered,
  probeTtlMs: number,
  probeTimeoutMs: number,
  now: () => number,
): OfferingProbe {
  if (!provisionableBackend(backend)) return immediateProbe(key, backend, false);
  const at = now();
  const existing = states.get(backend);
  if (existing?.status === "pending") {
    if (at - existing.startedAt < probeTimeoutMs * PROBE_GENERATION_DEADLINES) {
      return pendingProbeView(key, backend, existing);
    }
    const replacement = beginProbe(states, backend, key, stillOffered, probeTtlMs, now);
    return pendingProbeView(key, backend, replacement);
  }
  if (existing !== undefined && at < existing.expiresAt && existing.offerings.has(key)) {
    return immediateProbe(key, backend, existing.ready);
  }
  const pending = beginProbe(states, backend, key, stillOffered, probeTtlMs, now);
  return pendingProbeView(key, backend, pending);
}

function cacheProbes(
  stillOffered: StillOffered,
  {
    probeTtlMs = DEFAULT_PROBE_TTL_MS,
    probeTimeoutMs = DEFAULT_PROBE_TIMEOUT_MS,
    now = (): number => performance.now(),
  }: Pick<ProbeOptions, "probeTtlMs" | "probeTimeoutMs" | "now">,
): (offered: ResolvedBackends) => OfferingProbe[] {
  const states = new WeakMap<IsolationBackend, ProbeState>();
  const seen = new Map<string, IsolationBackend>();
  return (offered): OfferingProbe[] => {
    reconcileOfferings(states, seen, offered);
    return [...offered].map(([key, backend]) =>
      probeView(states, key, backend, stillOffered, probeTtlMs, probeTimeoutMs, now),
    );
  };
}

type ProbeScan =
  | Readonly<{ kind: "ready"; key: string; backend: IsolationBackend }>
  | Readonly<{ kind: "unavailable" }>
  | Readonly<{ kind: "pending" }>
  | Readonly<{ kind: "expired" }>;

function scanProbes(probes: readonly OfferingProbe[]): ProbeScan {
  let pending = false;
  let expired = false;
  for (const probe of probes) {
    const ready = probe.verdict();
    if (ready === undefined) {
      if (probe.deadlineConsumed()) {
        expired = true;
      } else {
        pending = true;
      }
    } else if (ready && probe.backend !== undefined) {
      return { kind: "ready", key: probe.key, backend: probe.backend };
    }
  }
  if (expired) return { kind: "expired" };
  if (pending) return { kind: "pending" };
  return { kind: "unavailable" };
}

type ScrapeOutcome =
  | Readonly<{ kind: "ready"; key: string; backend: IsolationBackend }>
  | Readonly<{ kind: "unavailable" }>
  | Readonly<{ kind: "deadline"; inFlight: boolean }>;

function settledOutcome(
  scan: ProbeScan,
  probes: readonly OfferingProbe[],
): ScrapeOutcome | undefined {
  if (scan.kind === "ready") return { kind: "ready", key: scan.key, backend: scan.backend };
  if (scan.kind === "unavailable") return { kind: "unavailable" };
  if (scan.kind === "expired") {
    return { kind: "deadline", inFlight: probes.some((probe) => probe.inFlight()) };
  }
  return undefined;
}

async function waitForWake(
  probes: readonly OfferingProbe[],
  deadline: Promise<"deadline">,
): Promise<"wake" | "deadline"> {
  const wake = Promise.withResolvers<"wake">();
  const unsubscribe = probes.map((probe) =>
    probe.subscribe((): void => {
      wake.resolve("wake");
    }),
  );
  try {
    return await Promise.race([wake.promise, deadline]);
  } finally {
    for (const unsubscribeProbe of unsubscribe) unsubscribeProbe();
  }
}

function consumeProbeDeadlines(probes: readonly OfferingProbe[]): ScrapeOutcome {
  for (const probe of probes) probe.consumeDeadline();
  return { kind: "deadline", inFlight: probes.some((probe) => probe.inFlight()) };
}

async function waitForOutcome(
  probes: readonly OfferingProbe[],
  schedule: ScheduleDeadline,
  timeoutMs: number,
): Promise<ScrapeOutcome> {
  const deadline = Promise.withResolvers<"deadline">();
  const cancel = schedule((): void => {
    deadline.resolve("deadline");
  }, timeoutMs);
  try {
    for (;;) {
      const settled = settledOutcome(scanProbes(probes), probes);
      if (settled !== undefined) return settled;
      if ((await waitForWake(probes, deadline.promise)) === "deadline") {
        return consumeProbeDeadlines(probes);
      }
    }
  } finally {
    cancel();
  }
}

function stateAvailable(probe: () => boolean): boolean {
  try {
    return probe();
  } catch {
    return false;
  }
}

export function createHealth(
  catalogue: () => AdmissionCatalogue,
  resolve: NodeServiceDependencies["resolveBackend"],
  closed: AbortSignal,
  probeState: () => boolean,
  options: ProbeOptions = {},
): () => Promise<NodeHealth> {
  function stillOffered(key: string): boolean {
    try {
      const current = catalogue();
      return current.enabled && !current.draining && backendKeys(current).has(key);
    } catch {
      return false;
    }
  }
  const probes = cacheProbes(stillOffered, options);
  const { probeTimeoutMs = DEFAULT_PROBE_TIMEOUT_MS, scheduleProbeDeadline = scheduleDeadline } =
    options;
  function status(): OfferedBackends | Exclude<NodeHealth, { ready: true }> {
    if (closed.aborted) return { live: false, ready: false, reason: "closed" };
    if (!stateAvailable(probeState)) {
      return { live: true, ready: false, reason: "state-unavailable" };
    }
    const current = catalogue();
    if (!current.enabled) return { live: true, ready: false, reason: "disabled" };
    if (current.draining) return { live: true, ready: false, reason: "draining" };
    return backendKeys(current);
  }
  return async (): Promise<NodeHealth> => {
    try {
      const current = status();
      if ("ready" in current) return current;
      const outcome = await waitForOutcome(
        probes(resolveBackends(current, resolve)),
        scheduleProbeDeadline,
        probeTimeoutMs,
      );
      const latest = status();
      if ("ready" in latest) return latest;
      if (outcome.kind === "ready") {
        const args = latest.get(outcome.key);
        if (args !== undefined && resolve(...args) === outcome.backend) {
          return { live: true, ready: true };
        }
      }
      if (outcome.kind === "deadline" && outcome.inFlight) {
        return { live: true, ready: false, reason: "backend-probe-running" };
      }
    } catch {
      // Provider failures are availability failures; never surface arbitrary probe detail.
      if (closed.aborted) return { live: false, ready: false, reason: "closed" };
    }
    return { live: true, ready: false, reason: "backend-unavailable" };
  };
}
