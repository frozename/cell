import type { BackendProbe, IsolationBackend } from "@cell/executor";

import { expect } from "bun:test";

import type { AdmissionCatalogue } from "../src/admission-catalogue.js";

import { configure } from "./node-service-fixture.js";

export type OfferedClass = AdmissionCatalogue["classes"][number];
export type Flavour = IsolationBackend["flavour"];
export type ScheduleDeadline = (expire: () => void, ms: number) => () => void;
export type ProbeLatch = ReturnType<typeof Promise.withResolvers<BackendProbe>>;

export function backendOffers(path: string): {
  backend: IsolationBackend;
  linux: OfferedClass;
  darwin: OfferedClass;
  catalogue: AdmissionCatalogue;
} {
  const { deps } = configure(path);
  const catalogue = deps.admission.catalogue();
  const source = catalogue.classes.find(({ kind }) => kind === "check" || kind === "build");
  if (source === undefined) throw new Error("Expected a fixture class");
  const backend = deps.resolveBackend(source.flavours[0], source.id);
  if (backend === undefined) throw new Error("Expected a fixture backend");
  return {
    backend,
    linux: { ...source, id: "linux", flavours: ["linux-container"] },
    darwin: { ...source, id: "darwin", flavours: ["darwin-native"] },
    catalogue: {
      ...catalogue,
      flavours: [
        { flavour: "linux-container", bun: [] },
        { flavour: "darwin-native", bun: [] },
      ],
    },
  };
}

export function wrapBackend(
  backend: IsolationBackend,
  flavour: Flavour,
  probe: () => Promise<BackendProbe>,
): IsolationBackend {
  return { ...backend, flavour, probe };
}

export function probeSequenceBackend(backend: IsolationBackend): {
  probed: IsolationBackend;
  probes: ProbeLatch[];
} {
  const probes: ProbeLatch[] = [];
  const probed = wrapBackend(backend, "linux-container", (): Promise<BackendProbe> => {
    const probe = Promise.withResolvers<BackendProbe>();
    probes.push(probe);
    return probe.promise;
  });
  return { probed, probes };
}

export function manualDeadlines(expectedMs: number): {
  deadlines: Set<() => void>;
  schedule: ScheduleDeadline;
} {
  const deadlines = new Set<() => void>();
  return {
    deadlines,
    schedule(expire, ms): () => void {
      expect(ms).toBe(expectedMs);
      deadlines.add(expire);
      return (): void => {
        deadlines.delete(expire);
      };
    },
  };
}

export function expireAll(deadlines: ReadonlySet<() => void>): void {
  for (const expire of [...deadlines]) expire();
}

export const available = { available: true, detail: "available" } as const;
export const unavailable = { available: false, detail: "unavailable" } as const;
export const notReady = { live: true, ready: false, reason: "backend-unavailable" } as const;
export const probeRunning = { live: true, ready: false, reason: "backend-probe-running" } as const;
