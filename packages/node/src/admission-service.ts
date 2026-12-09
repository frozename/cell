import { randomBytes } from "node:crypto";

import type { AdmissionGrant } from "./admission-catalogue.js";

import {
  type AdmissionCommit,
  type AdmissionOptions,
  AdmissionQueue,
  type AdmissionResult,
} from "./admission.js";
import { LeaseStore } from "./lease-store.js";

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
      const result = store.acquire(
        {
          id: randomBytes(16).toString("hex"),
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

export function createAdmission(options: AdmissionServiceOptions): AdmissionService {
  const store = new LeaseStore(
    options.databasePath,
    options.epochSeconds ?? ((): number => Math.floor(Date.now() / 1000)),
  );
  try {
    const queue = new AdmissionQueue(options, commitLease(store, options));
    return {
      acquire: (input) => queue.acquire(input),
      wake: (): void => {
        queue.wake();
      },
      close: (): void => {
        store.close();
      },
    };
  } catch (error) {
    store.close();
    throw error;
  }
}
