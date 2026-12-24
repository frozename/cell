import type { AcquireRequest, RcTrailer, SandboxClass } from "@cell/contract";

/** One finished exec of a workload: the class it ran on, its RC trailer and the timeout verdict. */
export type ClassSample = Readonly<{ classId: string; trailer: RcTrailer; timedOut: boolean }>;

export type ClassSelectorOptions = Readonly<{
  window?: number;
  minSamples?: number;
  maxWorkloads?: number;
  headroom?: number;
}>;

export type ClassSelectionInput = Readonly<{
  workload: string;
  request: Pick<AcquireRequest, "kind" | "class" | "flavour">;
  classes: readonly SandboxClass[];
  allowed?: readonly string[];
}>;

export type ClassSelectionReason =
  "requested" | "insufficient-data" | "covered" | "step-up" | "uncovered";

export type ClassSelection = Readonly<{ classId: string; reason: ClassSelectionReason }>;

export type ClassSelector = Readonly<{
  record(workload: string, sample: ClassSample): void;
  select(input: ClassSelectionInput): ClassSelection;
  workloads(): number;
}>;

export function createClassSelector(_options: ClassSelectorOptions = {}): ClassSelector {
  return {
    record: (): void => undefined,
    select: ({ request }): ClassSelection => ({ classId: request.class, reason: "requested" }),
    workloads: (): number => 0,
  };
}
