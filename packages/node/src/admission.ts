import {
  type AcquireRequest,
  AcquireRequestSchema,
  type AdmissionGateInputs,
  AdmissionGateInputsSchema,
  type NodeSandboxRefusal,
  SandboxOfferSchema,
} from "@cell/contract";
import { isDeepStrictEqual } from "node:util";

import type { StoredLease } from "./lease-schema.js";
import type { PoolRefusal } from "./lease-store.js";

import {
  type AdmissionCatalogue,
  type AdmissionGrant,
  type AdmissionPriority,
  eligibility,
  normalizeGrant,
  validateCatalogue,
} from "./admission-catalogue.js";
import {
  type AdmissionPoolAccounting,
  type AdmissionThresholds,
  evaluate,
  firstHostGate,
  isCount,
  isNonnegative,
  validateThresholds,
  withinClientLimit,
} from "./admission-gates.js";
import { PendingBook } from "./admission-pending.js";
import { type AdmissionScheduler, createScheduler } from "./admission-scheduler.js";
import { invalidConfiguration } from "./node-service-error.js";

export { type AdmissionCatalogue, eligibility } from "./admission-catalogue.js";
export { type AdmissionEvaluation, evaluate } from "./admission-gates.js";
export type { AdmissionScheduler } from "./admission-scheduler.js";

export type AdmissionOptions = {
  catalogue(): AdmissionCatalogue;
  snapshot(): AdmissionPoolAccounting;
  gateInputs: () => unknown;
  thresholds: AdmissionThresholds;
  scheduler?: AdmissionScheduler;
  /** Resolve the configured cap, including the v1 default of zero, for this client. */
  priorityCap(client: string): AdmissionPriority;
  activeLeaseCount(client: string): number;
  activeLeaseLimit: number;
  hostFacts?: () => unknown;
  onMeasurementError?: () => void;
  /** Most acquires queued at once across all clients. Defaults to 1024. */
  maxPending?: number;
  /** Most acquires one client may have queued at once. Defaults to 64. */
  maxPendingPerClient?: number;
};

const DEFAULT_MAX_PENDING = 1024;
const DEFAULT_MAX_PENDING_PER_CLIENT = 64;
/** How long a queued acquire's re-evaluation may reuse a client's lease-count reading. */
const SHARED_READING_TTL_MS = 100;

function queueLimit(value: number | undefined, fallback: number, name: string): number {
  const limit = value ?? fallback;
  if (!isCount(limit)) throw invalidConfiguration(`Invalid admission ${name}`);
  return limit;
}

type Failure = { kind: "failed"; failure: "provider" | "commit" | "deadline" };
export type AdmissionResult =
  | { kind: "invalid-request" }
  | { reason: NodeSandboxRefusal }
  | (AdmissionGrant & { kind: "granted"; lease: StoredLease })
  | { kind: "queue-full"; scope: "node" | "client" }
  | Failure;

export type CommitOutcome =
  | { kind: "granted"; lease: StoredLease }
  | { kind: "conflict"; reason: PoolRefusal }
  | { kind: "failed"; failure: "commit" | "deadline" };

export type AdmissionCommit = (
  request: AcquireRequest,
  grant: AdmissionGrant,
  withinDeadline: () => boolean,
  pool: AdmissionPoolAccounting["pool"],
) => CommitOutcome;

type Decision = AdmissionResult | { wait: NodeSandboxRefusal } | "retry";

export type AdmissionSuspension = "Draining" | "SandboxDisabled";
type Pending = {
  priority: AdmissionPriority;
  client: string;
  refusal?: AdmissionSuspension;
};

export class AdmissionQueue {
  private readonly pending = new PendingBook<Pending>();
  private readonly scheduler: AdmissionScheduler;
  private readonly thresholds: AdmissionThresholds;
  private readonly options: AdmissionOptions;
  private readonly commit: AdmissionCommit;
  private readonly activeLeaseLimit: number;
  private readonly maxPending: number;
  private readonly maxPendingPerClient: number;
  private shared: { at: number; eligible: Map<string, boolean> } | null = null;

  constructor(options: AdmissionOptions, commit: AdmissionCommit) {
    this.options = options;
    this.commit = commit;
    this.thresholds = { ...options.thresholds };
    validateThresholds(this.thresholds);
    if (firstHostGate(this.thresholds) !== null && typeof options.hostFacts !== "function") {
      throw invalidConfiguration(
        "Admission hostFacts provider is required for configured host gates",
      );
    }
    if (!isCount(options.activeLeaseLimit))
      throw invalidConfiguration("Invalid admission activeLeaseLimit");
    this.activeLeaseLimit = options.activeLeaseLimit;
    this.maxPending = queueLimit(options.maxPending, DEFAULT_MAX_PENDING, "maxPending");
    this.maxPendingPerClient = queueLimit(
      options.maxPendingPerClient,
      DEFAULT_MAX_PENDING_PER_CLIENT,
      "maxPendingPerClient",
    );
    validateCatalogue(options.catalogue());
    this.scheduler = options.scheduler ?? createScheduler();
  }

  wake(): void {
    this.shared = null;
    this.scheduler.wake();
  }

  refuseQueued(reason: AdmissionSuspension): void {
    for (const entry of this.pending.values()) entry.refusal ??= reason;
    this.wake();
  }

  private measurements(): AdmissionGateInputs | null {
    try {
      return AdmissionGateInputsSchema.parse(this.options.gateInputs());
    } catch {
      try {
        this.options.onMeasurementError?.();
      } catch {
        // Diagnostics must not replace the fail-closed result.
      }
      return null;
    }
  }

  private snapshot(): AdmissionPoolAccounting {
    const { pool, grantedCpuPct, unmeasuredCommitmentsGiB } = this.options.snapshot();
    if (!isCount(grantedCpuPct) || !isNonnegative(unmeasuredCommitmentsGiB)) {
      throw new TypeError("Invalid admission pool accounting");
    }
    return {
      pool: SandboxOfferSchema.shape.pool.parse(pool),
      grantedCpuPct,
      unmeasuredCommitmentsGiB,
    };
  }

  private check(
    request: AcquireRequest,
    grant: AdmissionGrant,
    snapshot: AdmissionPoolAccounting,
    measurements: AdmissionGateInputs | null,
    polling: boolean,
  ): NodeSandboxRefusal | null {
    const { hostFacts } = this.options;
    return evaluate({
      ...snapshot,
      requestedResources: grant.selectedClass.limits,
      higherPriorityPending: () =>
        this.pending.anyAbove(grant.effectivePriority, (client) =>
          polling ? this.sharedEligible(client) : this.readEligible(client),
        ),
      effectivePriority: grant.effectivePriority,
      measurements,
      thresholds: this.thresholds,
      ...(hostFacts === undefined ? {} : { readHostFacts: () => this.options.hostFacts?.() }),
      activeLeaseCount: () => this.options.activeLeaseCount(request.client),
      activeLeaseLimit: this.activeLeaseLimit,
    });
  }

  private readEligible(client: string): boolean {
    return withinClientLimit(() => this.options.activeLeaseCount(client), this.activeLeaseLimit);
  }

  /**
   * A queued grant may rest on a shared reading only if a fresh one agrees. A lease can expire
   * without waking the queue, so a cached "at its limit" client may have regained eligibility
   * and must keep its priority. The memo is dropped when the fresh reading disagrees.
   */
  private gate(
    request: AcquireRequest,
    grant: AdmissionGrant,
    snapshot: AdmissionPoolAccounting,
    measurements: AdmissionGateInputs | null,
    polling: boolean,
  ): NodeSandboxRefusal | null {
    const reason = this.check(request, grant, snapshot, measurements, polling);
    if (reason !== null || !polling) return reason;
    const confirmed = this.check(request, grant, snapshot, measurements, false);
    if (confirmed !== null) this.shared = null;
    return confirmed;
  }

  /**
   * Each count is a store query, so a poll tick would otherwise cost one read of every queued
   * client per waiter. Re-evaluations of queued acquires share one reading per client for at most
   * SHARED_READING_TTL_MS of scheduler time, and wake() and a grant discard it, because a release and a
   * suspension wake the queue and a grant changes a lease count. A request's first evaluation never reads the memo, so a
   * fresh acquire cannot be admitted past a client that became eligible a moment ago.
   */
  private sharedEligible(client: string): boolean {
    const now = this.scheduler.now();
    if (this.shared === null || now - this.shared.at >= SHARED_READING_TTL_MS) {
      this.shared = { at: now, eligible: new Map() };
    }
    const known = this.shared.eligible.get(client);
    if (known !== undefined) return known;
    const eligible = this.readEligible(client);
    this.shared.eligible.set(client, eligible);
    return eligible;
  }

  private readEligibility(
    request: AcquireRequest,
    entry?: Pending,
  ): ReturnType<typeof eligibility> {
    return entry?.refusal === undefined
      ? eligibility(request, this.options.catalogue())
      : { reason: entry.refusal };
  }

  private decide(
    request: AcquireRequest,
    grant: AdmissionGrant,
    withinDeadline: () => boolean,
    polling: boolean,
  ): Decision {
    const measurements = this.measurements();
    const snapshot = this.snapshot();
    const reason = this.gate(request, grant, snapshot, measurements, polling);
    if (reason !== null) return { wait: reason };
    const fresh = this.readEligibility(request);
    if ("reason" in fresh) return fresh;
    // An all-clear first observed at expiry is not a timely grant or a failing gate.
    if (!withinDeadline()) return { kind: "failed", failure: "deadline" };
    if (
      fresh.flavour !== grant.flavour ||
      !isDeepStrictEqual(fresh.selectedClass, grant.selectedClass)
    ) {
      return request.waitMs === 0 ? { kind: "failed", failure: "provider" } : "retry";
    }
    const outcome = this.commit(request, grant, withinDeadline, snapshot.pool);
    switch (outcome.kind) {
      case "granted": {
        return { ...grant, ...outcome };
      }
      case "conflict": {
        return { wait: outcome.reason };
      }
      case "failed": {
        return outcome;
      }
    }
  }

  private enqueue(entry: Pending): AdmissionResult | null {
    if (this.pending.has(entry)) return null;
    if (this.pending.clientSize(entry.client) >= this.maxPendingPerClient) {
      return { kind: "queue-full", scope: "client" };
    }
    if (this.pending.size >= this.maxPending) return { kind: "queue-full", scope: "node" };
    this.pending.add(entry);
    return null;
  }

  /** A result ends the request; a number is how many ms to wait, 0 meaning re-evaluate now. */
  private route(
    decision: Decision,
    request: AcquireRequest,
    entry: Pending,
    deadline: number,
  ): AdmissionResult | number {
    if (decision === "retry") return 0;
    if (!("wait" in decision)) return decision;
    const remaining = deadline - this.scheduler.now();
    if (request.waitMs === 0 || remaining <= 0) return { reason: decision.wait };
    return this.enqueue(entry) ?? remaining;
  }

  /**
   * Every exit calls leave() in the same turn that decided it. Routing the result through another
   * async function would defer the cleanup by a microtask and leave a decided entry blocking
   * lower priorities in the meantime.
   */
  private async run(
    request: AcquireRequest,
    initial: Pick<AdmissionGrant, "selectedClass" | "flavour">,
    priority: AdmissionPriority,
    deadline: number,
  ): Promise<AdmissionResult> {
    const withinDeadline = (): boolean => request.waitMs === 0 || this.scheduler.now() < deadline;
    const entry: Pending = { priority, client: request.client };
    let selection = initial;
    let polling = false;
    try {
      for (;;) {
        const grant = normalizeGrant(selection, request, priority);
        const routed = this.route(
          this.decide(request, grant, withinDeadline, polling),
          request,
          entry,
          deadline,
        );
        if (typeof routed !== "number") return this.leave(entry, routed);
        polling = true;
        if (routed > 0) await this.scheduler.wait(routed);
        const next = this.readEligibility(request, entry);
        if ("reason" in next) return this.leave(entry, next);
        selection = next;
      }
    } catch {
      return this.leave(entry, { kind: "failed", failure: "provider" });
    }
  }

  /**
   * Waiters are woken only when this request held a queue place or took a lease, so a refusal that
   * never queued costs the others nothing. Lease counts change only with a grant, which is the one
   * exit that discards the shared readings; a queue place leaving changes who is pending, not
   * any client's lease count.
   */
  private leave(entry: Pending, result: AdmissionResult): AdmissionResult {
    const queued = this.pending.has(entry);
    this.pending.delete(entry);
    const granted = "kind" in result && result.kind === "granted";
    if (granted) this.shared = null;
    if (queued || granted) this.scheduler.wake();
    return result;
  }

  async acquire(input: unknown): Promise<AdmissionResult> {
    const parsed = AcquireRequestSchema.safeParse(input);
    if (!parsed.success) return { kind: "invalid-request" };
    const request = parsed.data;
    try {
      const deadline = this.scheduler.now() + request.waitMs;
      const selection = this.readEligibility(request);
      if ("reason" in selection) return selection;
      const cap = this.options.priorityCap(request.client);
      if (!isCount(cap) || cap > 3) return { kind: "failed", failure: "provider" };
      const priority = cap < request.priority ? cap : request.priority;
      return await this.run(request, selection, priority, deadline);
    } catch {
      return { kind: "failed", failure: "provider" };
    }
  }
}
