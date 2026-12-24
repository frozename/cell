import type { RcTrailer, SandboxClass } from "@cell/contract";
import type { ClassSample } from "@cell/sdk";

type Shape = Readonly<{
  memGiB: number;
  cpuPct: number;
  timeoutS: number;
  kind?: SandboxClass["kind"];
  flavours?: SandboxClass["flavours"];
  prepare?: SandboxClass["network"]["prepare"];
  /** Limits the selector does not measure, over the defaults below. */
  limits?: Partial<SandboxClass["limits"]>;
  maxTtlS?: number;
  idleTtlS?: number;
}>;

export function sandboxClass(id: string, shape: Shape): SandboxClass {
  return {
    id,
    kind: shape.kind ?? "check",
    flavours: shape.flavours ?? ["linux-container"],
    limits: {
      memGiB: shape.memGiB,
      cpuPct: shape.cpuPct,
      pids: 512,
      timeoutS: shape.timeoutS,
      outputMaxBytes: 1_048_576,
      ...shape.limits,
    },
    maxTtlS: shape.maxTtlS ?? 900,
    ...(shape.idleTtlS === undefined ? {} : { idleTtlS: shape.idleTtlS }),
    network: { runtime: "none", prepare: shape.prepare ?? "none" },
  };
}

/** Three check sizes plus classes a selection must never move to. */
export const CLASSES: readonly SandboxClass[] = [
  sandboxClass("check-l", { memGiB: 12, cpuPct: 400, timeoutS: 900 }),
  sandboxClass("check-s", { memGiB: 4, cpuPct: 100, timeoutS: 300 }),
  sandboxClass("check-m", { memGiB: 6, cpuPct: 200, timeoutS: 600 }),
  sandboxClass("check-xs-registry", { memGiB: 1, cpuPct: 50, timeoutS: 60, prepare: "registry" }),
  sandboxClass("check-xs-darwin", {
    memGiB: 1,
    cpuPct: 50,
    timeoutS: 60,
    flavours: ["darwin-native"],
  }),
  sandboxClass("build-xs", { memGiB: 1, cpuPct: 50, timeoutS: 60, kind: "build" }),
];

const KIB_PER_GIB = 1024 * 1024;

type Usage = Readonly<{ memGiB: number; cpuPct: number; runS: number }>;

/** A successful exec on `classId` that used `usage`, timed by the run phase. */
export function sample(
  classId: string,
  usage: Usage,
  extra: Partial<ClassSample> = {},
): ClassSample {
  const trailer: RcTrailer = {
    rc: 0,
    secs: usage.runS,
    cpuS: (usage.cpuPct / 100) * usage.runS,
    peakRssKiB: Math.round(usage.memGiB * KIB_PER_GIB),
    phases: { request: 0.001, admit: 0.001, spawn: 0.05, run: usage.runS, collect: 0.002 },
  };
  return { classId, trailer, timedOut: false, request: { requirements: {} }, ...extra };
}

export function oom(classId: string, usage: Usage): ClassSample {
  return sample(classId, usage, {
    trailer: { ...sample(classId, usage).trailer, rc: 137 },
  });
}
