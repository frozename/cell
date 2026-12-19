import type { IsolationBackend } from "@cell/executor";

import { isOfferedKind } from "@cell/contract";

import type { AdmissionCatalogue } from "../admission-catalogue.js";
import type { NodeServiceDependencies } from "./types.js";

import { canProvision } from "./runtime-registry.js";

export type NotReadyReason =
  "closed" | "draining" | "disabled" | "state-unavailable" | "backend-unavailable";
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

function backendKeys(catalogue: AdmissionCatalogue): OfferedBackends {
  const enabledFlavours = new Set(catalogue.flavours.map(({ flavour }) => flavour));
  const backends = offeredClasses(catalogue).flatMap(({ id, flavours }) =>
    flavours
      .filter((flavour) => enabledFlavours.has(flavour))
      .map((flavour): [string, BackendArgs] => [JSON.stringify([flavour, id]), [flavour, id]]),
  );
  return new Map(backends);
}

const DEFAULT_PROBE_TTL_MS = 60_000;
const DEFAULT_PROBE_TIMEOUT_MS = 3_000;

type ScheduleDeadline = (expire: () => void, ms: number) => () => void;
type ProbeOptions = {
  readonly probeTtlMs?: number;
  readonly probeTimeoutMs?: number;
  readonly scheduleProbeDeadline?: ScheduleDeadline;
  readonly now?: () => number;
};

type ProbeEntry = { pending: Promise<boolean> } | { ready: boolean; expiresAt: number };

function scheduleDeadline(expire: () => void, ms: number): () => void {
  const timer = setTimeout(expire, ms);
  return (): void => {
    clearTimeout(timer);
  };
}

async function probeWithDeadline(
  resolve: ResolveBackend,
  args: BackendArgs,
  schedule: ScheduleDeadline,
  timeoutMs: number,
): Promise<boolean | undefined> {
  // A timeout is not a backend verdict: later scrapes must be able to retry it.
  const deadline = Promise.withResolvers<undefined>();
  const cancel = schedule((): void => {
    deadline.resolve(undefined);
  }, timeoutMs);
  const probe = Promise.resolve().then(async () => {
    const backend = resolve(...args);
    return provisionableBackend(backend) && (await backend.probe()).available;
  });
  try {
    return await Promise.race([deadline.promise, probe]);
  } finally {
    cancel();
  }
}

function cacheProbes(
  resolve: ResolveBackend,
  stillOffered: (key: string) => boolean,
  {
    probeTtlMs = DEFAULT_PROBE_TTL_MS,
    probeTimeoutMs = DEFAULT_PROBE_TIMEOUT_MS,
    scheduleProbeDeadline = scheduleDeadline,
    now = (): number => performance.now(),
  }: ProbeOptions,
): (offered: OfferedBackends) => ReadonlyMap<string, Promise<boolean>> {
  const entries = new Map<string, ProbeEntry>();
  function getProbe(key: string, args: BackendArgs): Promise<boolean> {
    const cached = entries.get(key);
    if (cached !== undefined) {
      if ("pending" in cached) return cached.pending;
      if (now() < cached.expiresAt) return Promise.resolve(cached.ready);
    }
    const entry: ProbeEntry = {
      pending: Promise.resolve()
        .then(() => probeWithDeadline(resolve, args, scheduleProbeDeadline, probeTimeoutMs))
        .catch((): false => false)
        .then((ready): boolean => {
          if (entries.get(key) !== entry) return false;
          entries.delete(key);
          if (ready === undefined || !stillOffered(key)) return false;
          entries.set(key, { ready, expiresAt: now() + probeTtlMs });
          return ready;
        })
        .catch((): false => false),
    };
    entries.set(key, entry);
    return entry.pending;
  }

  return (offered): ReadonlyMap<string, Promise<boolean>> => {
    for (const key of entries.keys()) {
      if (!offered.has(key)) entries.delete(key);
    }
    return new Map(
      [...offered].map(([key, args]): [string, Promise<boolean>] => [key, getProbe(key, args)]),
    );
  };
}

function firstAvailable(
  probes: ReadonlyMap<string, Promise<boolean>>,
  stillOffered: (key: string) => boolean,
): Promise<string | undefined> {
  const result = Promise.withResolvers<string | undefined>();
  let remaining = probes.size;
  if (remaining === 0) result.resolve(undefined);
  for (const [key, probe] of probes) {
    void probe.then((ready) => {
      if (ready && stillOffered(key)) result.resolve(key);
      remaining -= 1;
      if (remaining === 0) result.resolve(undefined);
    });
  }
  return result.promise;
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
  const probes = cacheProbes(resolve, stillOffered, options);
  function stillOffered(key: string): boolean {
    try {
      const current = catalogue();
      return current.enabled && !current.draining && backendKeys(current).has(key);
    } catch {
      return false;
    }
  }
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
      const ready = await firstAvailable(probes(current), stillOffered);
      const latest = status();
      if ("ready" in latest) return latest;
      if (ready !== undefined && latest.has(ready)) return { live: true, ready: true };
    } catch {
      // Provider failures are availability failures; never surface arbitrary probe detail.
      if (closed.aborted) return { live: false, ready: false, reason: "closed" };
    }
    return { live: true, ready: false, reason: "backend-unavailable" };
  };
}
