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

async function available(
  offered: AdmissionCatalogue["classes"],
  resolve: NodeServiceDependencies["resolveBackend"],
): Promise<boolean> {
  const backends = new Set(
    offered.flatMap(({ id, flavours }) => flavours.map((flavour) => resolve(flavour, id))),
  );
  const probes = await Promise.allSettled(
    [...backends].filter(provisionableBackend).map(async (backend) => await backend.probe()),
  );
  return probes.some((probe) => probe.status === "fulfilled" && probe.value.available);
}

const DEFAULT_PROBE_TTL_MS = 60_000;

type ProbeOptions = { readonly probeTtlMs?: number; readonly now?: () => number };

function cacheAvailability(
  resolve: NodeServiceDependencies["resolveBackend"],
  { probeTtlMs = DEFAULT_PROBE_TTL_MS, now = (): number => performance.now() }: ProbeOptions,
): (offered: AdmissionCatalogue["classes"]) => Promise<boolean> {
  let pending: Promise<boolean> | undefined;
  let cached: { ready: boolean; expiresAt: number } | undefined;
  return (offered): Promise<boolean> => {
    if (pending !== undefined) return pending;
    if (cached !== undefined && now() < cached.expiresAt) return Promise.resolve(cached.ready);
    // Publish the pending refresh before calling into the backend or its resolver.
    pending = Promise.resolve()
      .then(() => available(offered, resolve))
      .catch(() => false)
      .then((ready) => {
        cached = { ready, expiresAt: now() + probeTtlMs };
        return ready;
      })
      .finally(() => {
        pending = undefined;
      });
    return pending;
  };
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
  const backendAvailable = cacheAvailability(resolve, options);
  function status(): AdmissionCatalogue["classes"] | Exclude<NodeHealth, { ready: true }> {
    if (closed.aborted) return { live: false, ready: false, reason: "closed" };
    if (!stateAvailable(probeState)) {
      return { live: true, ready: false, reason: "state-unavailable" };
    }
    const current = catalogue();
    if (!current.enabled) return { live: true, ready: false, reason: "disabled" };
    if (current.draining) return { live: true, ready: false, reason: "draining" };
    const offered = offeredClasses(current);
    return offered.length === 0
      ? { live: true, ready: false, reason: "backend-unavailable" }
      : offered;
  }
  return async () => {
    try {
      const current = status();
      if ("ready" in current) return current;
      const ready = await backendAvailable(current);
      const latest = status();
      if ("ready" in latest) return latest;
      if (ready) return { live: true, ready: true };
    } catch {
      // Provider failures are availability failures; never surface arbitrary probe detail.
      if (closed.aborted) return { live: false, ready: false, reason: "closed" };
    }
    return { live: true, ready: false, reason: "backend-unavailable" };
  };
}
