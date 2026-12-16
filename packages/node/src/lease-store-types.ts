import {
  isFiniteMemory,
  isInteger,
  isPositiveInteger,
  type LeaseEvent,
  parseLease,
  type StoredGrantSnapshot,
  type StoredLease,
} from "./lease-schema.js";

export type AcquireLeaseInput = Pick<
  StoredLease,
  | "id"
  | "client"
  | "kind"
  | "class"
  | "pool"
  | "slot"
  | "memGiB"
  | "cpuPct"
  | "maxTtlS"
  | "idleTtlS"
  | "admission"
> &
  Omit<StoredGrantSnapshot, "execVerbs"> & { ttlS: number };

export type PoolLimits = { slots: number; memGiB: number; cpuQuotaPct: number };

export type Transitions = { transitions: LeaseEvent[] };
export type Changed = { changed: boolean } & Transitions;
export type StoppedUnit = { id: string; cleaned: boolean; retire?: string };
export type LeaseResults = { leases: StoredLease[] } & Transitions;
export type Renewal =
  | { kind: "renewed"; expiresAtS: number }
  | { kind: "expired" }
  | { kind: "unknown" }
  | { kind: "not-owned" };

export type Preemption = {
  outcome: "preempted" | "ineligible" | "unknown";
  state: StoredLease["state"] | "unknown";
};

export type PoolRefusal = "PoolMemoryExhausted" | "CpuQuotaExhausted" | "ConcurrencyCap";

export type Acquisition =
  | { granted: true; lease: StoredLease }
  | { granted: false; reason: PoolRefusal | "deadline" | null };

export function positive(value: number, name: string): void {
  if (!isPositiveInteger(value)) {
    throw new Error(`${name} must be a positive safe integer`);
  }
}

export function validateGrant(input: AcquireLeaseInput, limits: PoolLimits): void {
  const { memGiB, cpuPct, ttlS, maxTtlS, idleTtlS } = input;
  if (!isFiniteMemory(memGiB) || memGiB === 0)
    throw new Error("memGiB must be positive and finite");
  if (!isFiniteMemory(limits.memGiB)) throw new Error("Pool memGiB must be nonnegative and finite");
  for (const [name, value] of Object.entries({ cpuPct, ttlS, maxTtlS })) {
    positive(value, name);
  }
  if (idleTtlS !== null) {
    positive(idleTtlS, "idleTtlS");
  }
  for (const [name, value] of Object.entries({
    slots: limits.slots,
    cpuQuotaPct: limits.cpuQuotaPct,
  })) {
    if (!isInteger(value) || value < 0) {
      throw new Error(`Pool ${name} must be a nonnegative safe integer`);
    }
  }
}

export function optionalLease(row: unknown): StoredLease | null {
  return row === null ? null : parseLease(row);
}
