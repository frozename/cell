import { randomBytes } from "node:crypto";

import type { AdmissionGrant } from "./admission-catalogue.js";

import {
  type AdmissionCommit,
  type AdmissionOptions,
  AdmissionQueue,
  type AdmissionResult,
} from "./admission.js";
import { LeaseStore } from "./lease-store.js";
import { deriveWorkspaceKey } from "./workspace-key.js";

export type AdmissionServiceOptions = AdmissionOptions & {
  databasePath: string;
  pool: string;
  selectSlot(classId: string, flavour: AdmissionGrant["flavour"]): string;
  epochSeconds?: () => number;
};

export type AdmissionService = {
  /** Admit a request whose client identity and authorization were verified by the caller. */
  acquire(input: unknown): Promise<AdmissionResult>;
  /** Recheck waiters when catalogue state, reservations or measurements change. */
  wake(): void;
  close(): void;
};

function commitLease(store: LeaseStore, options: AdmissionServiceOptions): AdmissionCommit {
  return (request, grant, withinDeadline, pool) => {
    const { selectedClass, ttlS, flavour, effectivePriority, preemptible } = grant;
    try {
      const slot = options.selectSlot(selectedClass.id, flavour);
      const id = randomBytes(16).toString("hex");
      const result = store.acquire(
        {
          id,
          client: request.client,
          pool: options.pool,
          slot,
          kind: selectedClass.kind,
          class: selectedClass.id,
          memGiB: selectedClass.limits.memGiB,
          cpuPct: selectedClass.limits.cpuPct,
          ttlS,
          maxTtlS: selectedClass.maxTtlS,
          idleTtlS: selectedClass.idleTtlS ?? null,
          admission: { flavour, effectivePriority, preemptible },
          tag: request.tag,
          workspaceKey: deriveWorkspaceKey(
            request.client,
            selectedClass.kind,
            request.requirements.repoKey,
            id,
          ),
          limits: selectedClass.limits,
        },
        { slots: pool.slots.total, memGiB: pool.memGiB, cpuQuotaPct: pool.cpuQuotaPct },
        withinDeadline,
      );
      if (result.granted) return { kind: "granted", lease: result.lease };
      if (result.reason === "deadline") return { kind: "failed", failure: "deadline" };
      if (result.reason === null) return { kind: "failed", failure: "commit" };
      return { kind: "conflict", reason: result.reason };
    } catch {
      return { kind: "failed", failure: "commit" };
    }
  };
}

/** The caller owns the shared store and its restart and close lifecycle. */
export function createAdmissionWithStore(
  options: AdmissionServiceOptions,
  store: LeaseStore,
): Omit<AdmissionService, "close"> {
  const queue = new AdmissionQueue(options, commitLease(store, options));
  return {
    acquire: (input) => queue.acquire(input),
    wake: (): void => {
      queue.wake();
    },
  };
}

export function createAdmission(options: AdmissionServiceOptions): AdmissionService {
  const store = new LeaseStore(
    options.databasePath,
    options.epochSeconds ?? ((): number => Math.floor(Date.now() / 1000)),
  );
  try {
    return {
      ...createAdmissionWithStore(options, store),
      close: (): void => {
        store.close();
      },
    };
  } catch (error) {
    store.close();
    throw error;
  }
}
