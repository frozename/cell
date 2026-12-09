import type {
  AcquireRequest,
  AdmissionGateInputs,
  NodeSandboxRefusal,
  Resources,
  SandboxClass,
  SandboxOffer,
} from "@cell/contract";

import { AdmissionGateInputsSchema } from "@cell/contract";

type Pool = SandboxOffer["pool"];
type Flavour = SandboxOffer["flavours"][number];
type Priority = AcquireRequest["priority"];

export type HostFacts = {
  freeDiskGiB: number;
  freeInodesPct: number;
  onAc: boolean;
  thermal: "nominal" | "fair" | "serious" | "critical";
};
export type AdmissionThresholds = {
  hostMemoryReserveGiB: number;
  maxLoad1: number;
  maxSwapPct: number;
  minDiskGiB?: number;
  minInodesPct?: number;
  requireAc?: boolean;
  maxThermal?: HostFacts["thermal"];
};
export type Evaluation = {
  pool: Pool;
  activeCpuPct: number;
  resources: Resources;
  higherPriorityPending: boolean;
  effectivePriority: Priority;
  unmeasuredCommitmentsGiB: number;
  measurements: AdmissionGateInputs | null;
  thresholds: AdmissionThresholds;
  hostFacts?: HostFacts;
  clientCount: number;
  clientLimit: number;
};

/** Evaluates a snapshot in contract order. Missing measurements fail closed at the memory gate. */
export function evaluate(input: Evaluation): NodeSandboxRefusal | null {
  const { pool, resources, measurements: m, thresholds: t, hostFacts: h } = input;
  if (pool.usedGiB + resources.memGiB > pool.memGiB) return "PoolMemoryExhausted";
  if (input.activeCpuPct + resources.cpuPct > pool.cpuQuotaPct) return "CpuQuotaExhausted";
  if (pool.slots.used + 1 > pool.slots.total || input.higherPriorityPending)
    return "ConcurrencyCap";
  if (
    m === null ||
    m.hostMemoryAvailableGiB - input.unmeasuredCommitmentsGiB - resources.memGiB <
      t.hostMemoryReserveGiB
  )
    return "HostMemoryHeadroomLow";
  if (m.load1 > t.maxLoad1) return "LoadHigh";
  if (m.swapPct > t.maxSwapPct) return "SwapHigh";
  const hostReason = h === undefined ? null : hostGate(h, t);
  if (hostReason !== null) return hostReason;
  if (m.guardBand === "closed" || (m.guardBand === "throttled" && input.effectivePriority < 2))
    return "InferenceGuardClosed";
  if (input.clientCount >= input.clientLimit) return "ClientQuotaExceeded";
  return null;
}

function hostGate(h: HostFacts, t: AdmissionThresholds): NodeSandboxRefusal | null {
  if (t.minDiskGiB !== undefined && h.freeDiskGiB < t.minDiskGiB) return "DiskLow";
  if (t.minInodesPct !== undefined && h.freeInodesPct < t.minInodesPct) return "InodesLow";
  if (t.requireAc === true && !h.onAc) return "OnBattery";
  const thermal = ["nominal", "fair", "serious", "critical"];
  if (t.maxThermal !== undefined && thermal.indexOf(h.thermal) > thermal.indexOf(t.maxThermal))
    return "ThermalHigh";
  return null;
}

export type AdmissionCatalogue = {
  enabled: boolean;
  draining: boolean;
  kinds: SandboxOffer["kinds"];
  classes: SandboxClass[];
  flavours: {
    flavour: Flavour;
    os: NonNullable<AcquireRequest["requirements"]["os"]>;
    bun: string[];
  }[];
};
export type Eligibility =
  { reason: NodeSandboxRefusal } | { selected: SandboxClass; flavour: Flavour };

export function eligibility(request: AcquireRequest, catalogue: AdmissionCatalogue): Eligibility {
  if (!catalogue.enabled) return { reason: "SandboxDisabled" };
  if (catalogue.draining) return { reason: "Draining" };
  const selected = catalogue.classes.find(
    (entry) => entry.id === request.class && entry.kind === request.kind,
  );
  if (
    ["agent", "eval", "service", "macos-ui"].includes(request.kind) ||
    !catalogue.kinds.includes(request.kind) ||
    (selected !== undefined && selected.network.runtime !== "none")
  )
    return { reason: "KindNotOffered" };
  if (selected === undefined) return { reason: "ClassUnknown" };
  let flavours = catalogue.flavours.filter(
    (item) =>
      selected.flavours.includes(item.flavour) &&
      (request.flavour === undefined || item.flavour === request.flavour),
  );
  if (flavours.length === 0) return { reason: "FlavourUnavailable" };
  flavours = flavours.filter(
    (item) => request.requirements.os === undefined || item.os === request.requirements.os,
  );
  if (flavours.length === 0) return { reason: "FlavourUnavailable" };
  flavours = flavours.filter(
    (item) => request.requirements.bun === undefined || item.bun.includes(request.requirements.bun),
  );
  const first = flavours[0];
  if (first === undefined) return { reason: "ToolchainMissing" };
  return { selected, flavour: first.flavour };
}

export type AdmissionSnapshot = Pick<
  Evaluation,
  "pool" | "activeCpuPct" | "unmeasuredCommitmentsGiB"
>;
export type AdmissionScheduler = { now(): number; wait(ms: number): Promise<void>; wake(): void };
export type AdmissionOptions = {
  catalogue(): AdmissionCatalogue;
  snapshot(): AdmissionSnapshot;
  gateInputs(): unknown;
  thresholds: AdmissionThresholds;
  scheduler: AdmissionScheduler;
  priorityCap(client: string): Priority | undefined;
  clientCount(client: string): number;
  clientLimit: number;
  hostFacts?: () => HostFacts;
  commit(request: AcquireRequest, selected: SandboxClass, flavour: Flavour, ttlS: number): void;
};
export type AdmissionResult =
  | { reason: NodeSandboxRefusal }
  | { selected: SandboxClass; flavour: Flavour; ttlS: number; effectivePriority: Priority };

/**
 * The optional host-facts source controls disk, inode, AC and thermal gates; absent source passes them.
 * Client quota is an injected count compared with the configured limit. Invalid or throwing gate
 * providers fail closed at HostMemoryHeadroomLow. The embedder commits grants synchronously so
 * subsequent snapshots include them, and wakes the scheduler whenever admission state changes.
 */
export class AdmissionQueue {
  private readonly pending = new Set<{ priority: Priority }>();
  private readonly options: AdmissionOptions;
  constructor(options: AdmissionOptions) {
    this.options = options;
  }

  async acquire(request: AcquireRequest): Promise<AdmissionResult> {
    const initial = eligibility(request, this.options.catalogue());
    if ("reason" in initial) return initial;
    const priority = Math.min(
      request.priority,
      this.options.priorityCap(request.client) ?? 0,
    ) as Priority;
    const entry = { priority };
    const deadline = this.options.scheduler.now() + request.waitMs;
    this.pending.add(entry);
    try {
      return await this.run(request, initial, priority, deadline);
    } finally {
      this.pending.delete(entry);
      this.options.scheduler.wake();
    }
  }

  private measurements(): AdmissionGateInputs | null {
    try {
      const result = AdmissionGateInputsSchema.safeParse(this.options.gateInputs());
      return result.success ? result.data : null;
    } catch {
      return null;
    }
  }

  private async run(
    request: AcquireRequest,
    initial: Extract<Eligibility, { selected: SandboxClass }>,
    priority: Priority,
    deadline: number,
  ): Promise<AdmissionResult> {
    const catalogue = this.options.catalogue();
    if (!catalogue.enabled) return { reason: "SandboxDisabled" };
    if (catalogue.draining) return { reason: "Draining" };
    const measurements = this.measurements();
    const facts = this.options.hostFacts?.();
    const reason = evaluate({
      ...this.options.snapshot(),
      resources: initial.selected.limits,
      higherPriorityPending: [...this.pending].some((other) => other.priority > priority),
      effectivePriority: priority,
      measurements,
      thresholds: this.options.thresholds,
      ...(facts === undefined ? {} : { hostFacts: facts }),
      clientCount: this.options.clientCount(request.client),
      clientLimit: this.options.clientLimit,
    });
    if (reason === null) {
      const ttlS = Math.min(request.ttlS, initial.selected.maxTtlS);
      this.options.commit(request, initial.selected, initial.flavour, ttlS);
      return { ...initial, ttlS, effectivePriority: priority };
    }
    const remaining = deadline - this.options.scheduler.now();
    if (remaining <= 0) return { reason };
    await this.options.scheduler.wait(remaining);
    return await this.run(request, initial, priority, deadline);
  }
}
