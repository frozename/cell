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

function offeredClasses(
  catalogue: AdmissionCatalogue,
  gitIn: boolean,
): AdmissionCatalogue["classes"] {
  return catalogue.classes.filter(
    ({ kind, network }) =>
      canProvision(kind, gitIn) && isOfferedKind(kind) && network.runtime === "none",
  );
}

type ResolveBackend = NodeServiceDependencies["resolveBackend"];
type BackendArgs = Parameters<ResolveBackend>;
type OfferedBackends = ReadonlyMap<string, BackendArgs>;
type ResolvedBackends = ReadonlyMap<string, IsolationBackend | undefined>;
type StillOffered = (key: string) => boolean;

function backendKeys(catalogue: AdmissionCatalogue, gitIn: boolean): OfferedBackends {
  const enabledFlavours = new Set(catalogue.flavours.map(({ flavour }) => flavour));
  const backends = offeredClasses(catalogue, gitIn).flatMap(({ id, flavours }) =>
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
const MIN_PROBE_TIMEOUT_MS = 1;
const MAX_PROBE_TIMEOUT_MS = 600_000;
const PROBE_GENERATION_DEADLINES = 5;
// A backend probe cannot be cancelled, so every unsettled probe of one backend object (the
// current generation plus the generations abandoned for age) counts against this cap until it
// settles. Three probes that never settle exhaust the capacity of that backend object: no
// further probe starts for it, and that object's offerings stay "backend-probe-running" until one
// of the three settles or the object is replaced by a new one. An offering backed by another,
// ready backend object still reports ready. Typically a settling probe unblocks the object, but
// an abandoned probe that settles with no offering shared with the pending current generation
// frees a slot without adopting a verdict, so readiness waits until that generation ages out.
// The cap never frees by time. Probe TTL does not apply either: it ages settled verdicts only,
// and a probe that never settles produces none. Reaching the cap takes two generation ages after
// the first probe; with the default timeout that is 30 seconds of scrapes.
const MAX_IN_FLIGHT_PROBES = 3;
const MAX_INVALIDATED_OFFERINGS = 64;

type ScheduleDeadline = (expire: () => void, ms: number) => () => void;
type ProbeOptions = {
  /** The node's git-in mode is on, so terminal and scratch classes are provisioned. */
  readonly gitIn?: boolean;
  /**
   * Freshness of a settled verdict; a negative verdict is also the retry backoff. It is neither
   * clamped nor validated: zero, a negative value or NaN leaves every verdict stale. Each scrape
   * that finds no pending generation starts a new probe, so a backend that settles is probed on
   * every non-overlapping scrape; concurrent scrapes share the pending probe. Only unsettled
   * probes are capped, and TTL never frees capacity they hold. The node service passes no
   * options, so the defaults apply.
   */
  readonly probeTtlMs?: number;
  /**
   * How long one readiness scrape waits. The backend probe itself is never cancelled. A finite
   * value is clamped to 1 ms..10 minutes; NaN and infinities fall back to the 3 000 ms default.
   * A wedged probe generation is replaced at five times the effective value, unless the backend
   * object already holds the in-flight cap, in which case it is not replaced.
   */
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
  readonly startedAt: number;
  probeSettled: boolean;
  verdictConsumed: boolean;
  invalidationOverflow: boolean;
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
type BackendProbeRecord = {
  current: ProbeState | undefined;
  readonly abandoned: Set<PendingProbe>;
  readonly inFlight: Set<PendingProbe>;
  readonly listeners: Set<() => void>;
};

export type OfferingProbe = {
  readonly key: string;
  readonly backend: IsolationBackend | undefined;
  readonly verdict: () => boolean | undefined;
  readonly inFlight: () => boolean;
  readonly deadlineConsumed: () => boolean;
  readonly consumeDeadline: () => void;
  readonly subscribe: (listener: () => void) => () => void;
  readonly waiterCount: () => number;
};

function scheduleDeadline(expire: () => void, ms: number): () => void {
  const timer = setTimeout(expire, ms);
  return (): void => {
    clearTimeout(timer);
  };
}

function clampedProbeTimeout(ms: number | undefined): number {
  if (ms === undefined || !Number.isFinite(ms)) return DEFAULT_PROBE_TIMEOUT_MS;
  return Math.min(MAX_PROBE_TIMEOUT_MS, Math.max(MIN_PROBE_TIMEOUT_MS, ms));
}

async function runProbe(backend: IsolationBackend): Promise<boolean> {
  return provisionableBackend(backend) && (await backend.probe()).available;
}

function wakeListeners(record: BackendProbeRecord): void {
  const listeners = [...record.listeners];
  record.listeners.clear();
  for (const listener of listeners) listener();
}

function verdictOfferings(state: PendingProbe, stillOffered: StillOffered): Set<string> {
  return new Set(
    [...state.offerings].filter(
      (offering) => !state.invalidated.has(offering) && stillOffered(offering),
    ),
  );
}

function adoptVerdict(
  record: BackendProbeRecord,
  state: PendingProbe,
  ready: boolean,
  offerings: Set<string>,
  probeTtlMs: number,
  now: () => number,
): void {
  state.verdictConsumed = true;
  state.settlement = { ready, offerings };
  record.current =
    offerings.size === 0
      ? undefined
      : {
          status: "cached",
          ready,
          expiresAt: now() + probeTtlMs,
          offerings,
        };
}

function sharedOfferings(left: ReadonlySet<string>, right: ReadonlySet<string>): Set<string> {
  return new Set([...left].filter((offering) => right.has(offering)));
}

function abandonProbe(record: BackendProbeRecord, state: PendingProbe): void {
  if (state.probeSettled) return;
  record.abandoned.add(state);
}

function acceptAbandonedVerdict(
  record: BackendProbeRecord,
  state: PendingProbe,
  ready: boolean,
  stillOffered: StillOffered,
  probeTtlMs: number,
  now: () => number,
): void {
  if (!record.abandoned.delete(state) || state.verdictConsumed) return;
  const offerings = verdictOfferings(state, stillOffered);
  state.settlement = { ready, offerings };
  const current = record.current;
  if (current?.status !== "pending") return;
  const applicable = sharedOfferings(verdictOfferings(current, stillOffered), offerings);
  if (applicable.size === 0) return;
  abandonProbe(record, current);
  adoptVerdict(record, current, ready, applicable, probeTtlMs, now);
}

function settleProbe(
  record: BackendProbeRecord,
  state: PendingProbe,
  ready: boolean,
  stillOffered: StillOffered,
  probeTtlMs: number,
  now: () => number,
): void {
  state.probeSettled = true;
  record.inFlight.delete(state);
  if (record.current === state) {
    adoptVerdict(record, state, ready, verdictOfferings(state, stillOffered), probeTtlMs, now);
  } else {
    acceptAbandonedVerdict(record, state, ready, stillOffered, probeTtlMs, now);
  }
  wakeListeners(record);
}

function backendRecord(
  states: WeakMap<IsolationBackend, BackendProbeRecord>,
  backend: IsolationBackend,
): BackendProbeRecord {
  const existing = states.get(backend);
  if (existing !== undefined) return existing;
  const record: BackendProbeRecord = {
    current: undefined,
    abandoned: new Set(),
    inFlight: new Set(),
    listeners: new Set(),
  };
  states.set(backend, record);
  return record;
}

function beginProbe(
  record: BackendProbeRecord,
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
    startedAt: now(),
    probeSettled: false,
    verdictConsumed: false,
    invalidationOverflow: false,
    settlement: undefined,
    deadlineConsumed: false,
  };
  record.current = state;
  record.inFlight.add(state);
  void runProbe(backend)
    .catch((): boolean => false)
    .then((ready): void => {
      settleProbe(record, state, ready, stillOffered, probeTtlMs, now);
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
    waiterCount: () => 0,
  };
}

function invalidatePendingOffering(state: PendingProbe, key: string): void {
  if (!state.offerings.delete(key)) return;
  if (state.invalidated.size < MAX_INVALIDATED_OFFERINGS) {
    state.invalidated.add(key);
  } else {
    state.invalidationOverflow = true;
  }
}

function invalidateOffering(
  states: WeakMap<IsolationBackend, BackendProbeRecord>,
  backend: IsolationBackend,
  key: string,
): void {
  const record = states.get(backend);
  if (record === undefined) return;
  const current = record.current;
  if (current?.status === "pending") {
    invalidatePendingOffering(current, key);
  } else if (current !== undefined) {
    current.offerings.delete(key);
  }
  for (const abandoned of record.abandoned) invalidatePendingOffering(abandoned, key);
}

function reconcileOfferings(
  states: WeakMap<IsolationBackend, BackendProbeRecord>,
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

function subscribeProbe(record: BackendProbeRecord, listener: () => void): () => void {
  record.listeners.add(listener);
  return (): void => {
    record.listeners.delete(listener);
  };
}

function trackOffering(state: PendingProbe, key: string): void {
  if (!state.invalidationOverflow && !state.invalidated.has(key)) state.offerings.add(key);
}

function probeVerdict(
  record: BackendProbeRecord,
  key: string,
  now: () => number,
): boolean | undefined {
  const current = record.current;
  if (current === undefined) return false;
  if (current.status === "cached") {
    return now() < current.expiresAt && current.offerings.has(key) ? current.ready : false;
  }
  trackOffering(current, key);
  return undefined;
}

function currentPending(record: BackendProbeRecord): PendingProbe | undefined {
  return record.current?.status === "pending" ? record.current : undefined;
}

function inFlightProbeCount(record: BackendProbeRecord): number {
  return record.inFlight.size;
}

function generationVerdict(state: PendingProbe | undefined, key: string): boolean | undefined {
  const settlement = state?.settlement;
  if (state === undefined || settlement === undefined) return undefined;
  if (state.invalidated.has(key)) return false;
  return settlement.ready && settlement.offerings.has(key);
}

function backendProbeView(
  key: string,
  backend: IsolationBackend,
  record: BackendProbeRecord,
  now: () => number,
  generation?: PendingProbe,
): OfferingProbe {
  return {
    key,
    backend,
    verdict: () => generationVerdict(generation, key) ?? probeVerdict(record, key, now),
    inFlight: () => currentPending(record) !== undefined,
    deadlineConsumed: () => currentPending(record)?.deadlineConsumed === true,
    consumeDeadline: (): void => {
      const current = currentPending(record);
      if (current !== undefined) current.deadlineConsumed = true;
    },
    subscribe: (listener): (() => void) => subscribeProbe(record, listener),
    waiterCount: () => record.listeners.size,
  };
}

function generationExpired(state: PendingProbe, at: number, probeTimeoutMs: number): boolean {
  return at - state.startedAt >= probeTimeoutMs * PROBE_GENERATION_DEADLINES;
}

function probeView(
  states: WeakMap<IsolationBackend, BackendProbeRecord>,
  key: string,
  backend: IsolationBackend | undefined,
  stillOffered: StillOffered,
  probeTtlMs: number,
  probeTimeoutMs: number,
  now: () => number,
): OfferingProbe {
  if (!provisionableBackend(backend)) return immediateProbe(key, backend, false);
  const record = backendRecord(states, backend);
  const current = record.current;
  if (current?.status === "pending") {
    if (
      !generationExpired(current, now(), probeTimeoutMs) ||
      inFlightProbeCount(record) >= MAX_IN_FLIGHT_PROBES
    ) {
      return backendProbeView(key, backend, record, now, current);
    }
    abandonProbe(record, current);
    const replacement = beginProbe(record, backend, key, stillOffered, probeTtlMs, now);
    return backendProbeView(key, backend, record, now, replacement);
  }
  if (current !== undefined && now() < current.expiresAt && current.offerings.has(key)) {
    return backendProbeView(key, backend, record, now);
  }
  if (inFlightProbeCount(record) >= MAX_IN_FLIGHT_PROBES) {
    return backendProbeView(key, backend, record, now);
  }
  const pending = beginProbe(record, backend, key, stillOffered, probeTtlMs, now);
  return backendProbeView(key, backend, record, now, pending);
}

export function createBackendProbeCache(
  stillOffered: StillOffered,
  {
    probeTtlMs = DEFAULT_PROBE_TTL_MS,
    probeTimeoutMs = DEFAULT_PROBE_TIMEOUT_MS,
    now = (): number => performance.now(),
  }: Pick<ProbeOptions, "probeTtlMs" | "probeTimeoutMs" | "now">,
): (offered: ResolvedBackends) => OfferingProbe[] {
  const timeoutMs = clampedProbeTimeout(probeTimeoutMs);
  const states = new WeakMap<IsolationBackend, BackendProbeRecord>();
  const seen = new Map<string, IsolationBackend>();
  return (offered): OfferingProbe[] => {
    reconcileOfferings(states, seen, offered);
    return [...offered].map(([key, backend]) =>
      probeView(states, key, backend, stillOffered, probeTtlMs, timeoutMs, now),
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

export function waitForProbeOutcome(
  probes: readonly OfferingProbe[],
  schedule: ScheduleDeadline,
  timeoutMs: number,
): Promise<ScrapeOutcome> {
  const deadline = Promise.withResolvers<"deadline">();
  const cancel = schedule((): void => {
    deadline.resolve("deadline");
  }, timeoutMs);
  return waitForOutcome(probes, deadline.promise, cancel);
}

async function waitForOutcome(
  probes: readonly OfferingProbe[],
  deadline: Promise<"deadline">,
  cancel: () => void,
): Promise<ScrapeOutcome> {
  try {
    for (;;) {
      const settled = settledOutcome(scanProbes(probes), probes);
      if (settled !== undefined) return settled;
      if ((await waitForWake(probes, deadline)) === "deadline") {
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
      return current.enabled && !current.draining && backendKeys(current, gitIn).has(key);
    } catch {
      return false;
    }
  }
  const probeTimeoutMs = clampedProbeTimeout(options.probeTimeoutMs);
  const gitIn = options.gitIn === true;
  const probes = createBackendProbeCache(stillOffered, { ...options, probeTimeoutMs });
  const { scheduleProbeDeadline = scheduleDeadline } = options;
  let scrapeSequence = 0;
  let stateFailureSequence = 0;
  function status(stateReady: boolean): OfferedBackends | Exclude<NodeHealth, { ready: true }> {
    if (closed.aborted) return { live: false, ready: false, reason: "closed" };
    if (!stateReady) {
      return { live: true, ready: false, reason: "state-unavailable" };
    }
    const current = catalogue();
    if (!current.enabled) return { live: true, ready: false, reason: "disabled" };
    if (current.draining) return { live: true, ready: false, reason: "draining" };
    return backendKeys(current, gitIn);
  }
  function observeState(): { readonly sequence: number; readonly ready: boolean } {
    scrapeSequence += 1;
    const sequence = scrapeSequence;
    const ready = stateAvailable(probeState);
    if (!ready) stateFailureSequence = sequence;
    return { sequence, ready };
  }
  return async (): Promise<NodeHealth> => {
    try {
      const { sequence, ready: stateReady } = observeState();
      const current = status(stateReady);
      if ("ready" in current) return current;
      const outcome = await waitForProbeOutcome(
        probes(resolveBackends(current, resolve)),
        scheduleProbeDeadline,
        probeTimeoutMs,
      );
      const latest = status(stateReady && stateFailureSequence <= sequence);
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
