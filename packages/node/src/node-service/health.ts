import type { IsolationBackend } from "@cell/executor";

import { isOfferedKind } from "@cell/contract";

import type { AdmissionCatalogue } from "../admission-catalogue.js";
import type { NodeServiceDependencies } from "./types.js";

import { canProvision } from "./runtime-registry.js";

export type NotReadyReason = "closed" | "draining" | "disabled" | "backend-unavailable";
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

async function available(
  catalogue: AdmissionCatalogue,
  resolve: NodeServiceDependencies["resolveBackend"],
): Promise<boolean> {
  const offered = catalogue.classes.filter(
    ({ kind, network }) => canProvision(kind) && isOfferedKind(kind) && network.runtime === "none",
  );
  const backends = new Set(
    offered.flatMap(({ id, flavours }) => flavours.map((flavour) => resolve(flavour, id))),
  );
  const probes = await Promise.allSettled(
    [...backends].filter(provisionableBackend).map(async (backend) => await backend.probe()),
  );
  return probes.some((probe) => probe.status === "fulfilled" && probe.value.available);
}

export function createHealth(
  catalogue: () => AdmissionCatalogue,
  resolve: NodeServiceDependencies["resolveBackend"],
  closed: AbortSignal,
): () => Promise<NodeHealth> {
  function status(): AdmissionCatalogue | Exclude<NodeHealth, { ready: true }> {
    if (closed.aborted) return { live: false, ready: false, reason: "closed" };
    const current = catalogue();
    if (!current.enabled) return { live: true, ready: false, reason: "disabled" };
    if (current.draining) return { live: true, ready: false, reason: "draining" };
    return current;
  }
  return async () => {
    try {
      const current = status();
      if ("ready" in current) return current;
      const ready = await available(current, resolve);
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
