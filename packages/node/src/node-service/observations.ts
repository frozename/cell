import type { ShadowOutcome } from "@cell/executor";

import type { ExecTiming } from "../data-plane/exec-timeline.js";

import { createExecObservations, type NodeExecTimings } from "./exec-observations.js";

export type NodeCounters = Readonly<{
  /** Startup inventory units without an active lease after reconciliation. */
  orphanUnits: number;
  /** Distinct pool/slot incidents of unproven termination or retirement; retries count once. */
  leakedSlots: number;
  /** Decoded sync requests with a reject or quota outcome; excludes terminal lease states. */
  syncRejects: number;
  /** Decoded git-in requests with a reject or quota outcome, bundle refusals included. */
  gitInRejects: number;
  /** Requests refused by header, duplicate-key, body framing or archive decode guards. */
  decodeGuardTrips: number;
}>;

/** How sync installed the files the content store offered for a clone, since the store opened. */
export type NodeContentPlacements = Readonly<{
  /** Installed by sharing the store file's extents. */
  reflinked: number;
  /** Installed by writing their verified bytes, because a clone was refused or failed a check. */
  copied: number;
}>;

/** How checks compared with the recorded pass for the same inputs. A check no key covers is not counted. */
export type NodeCheckCacheOutcomes = Readonly<{
  /** No pass was recorded for the inputs. */
  miss: number;
  /** The same exit, stdout and stderr as the recorded pass. */
  match: number;
  /** Any difference from the recorded pass, a failure or a refused run included. */
  mismatch: number;
}>;

type Phase = "stateOpen" | "workspaceRecovery" | "request" | "sweep" | "shutdown";
export type NodePhaseTiming = Readonly<{ count: number; totalMs: number; maxMs: number }>;
export type NodeSnapshot = Readonly<{
  counters: NodeCounters;
  phases: Readonly<Record<Phase, NodePhaseTiming>>;
  /** Exec phase timings; present only when `execTimings` is `local` or `trailer`. */
  exec?: NodeExecTimings;
  /** Shadow check-cache comparisons; present only when `checkCache` is set. */
  checkCache?: NodeCheckCacheOutcomes;
  /** Present only when the node's content store was opened with `reflink`. */
  content?: NodeContentPlacements;
}>;

/** Adds the content section when the store counts placements, which it does only with `reflink`. */
export function withContentPlacements(
  snapshot: NodeSnapshot,
  placements: { readonly reflink: number; readonly copy: number } | undefined,
): NodeSnapshot {
  if (placements === undefined) return snapshot;
  return { ...snapshot, content: { reflinked: placements.reflink, copied: placements.copy } };
}

function emptyTiming(): NodePhaseTiming {
  return { count: 0, totalMs: 0, maxMs: 0 };
}

export function createObservations(
  execTimings = false,
  shadowsChecks = false,
): {
  snapshot(): NodeSnapshot;
  increment(counter: keyof NodeCounters, by?: number): void;
  recordExec(timing: ExecTiming): void;
  recordShadow(outcome: ShadowOutcome): void;
  start(phase: Phase): () => void;
  cleanup(pool: string, slot: string, stopped: { cleaned: boolean; retire?: string }): void;
  unresolvedCleanupCount(): number;
} {
  const counters = {
    orphanUnits: 0,
    leakedSlots: 0,
    syncRejects: 0,
    gitInRejects: 0,
    decodeGuardTrips: 0,
  };
  const phases = {
    stateOpen: emptyTiming(),
    workspaceRecovery: emptyTiming(),
    request: emptyTiming(),
    sweep: emptyTiming(),
    shutdown: emptyTiming(),
  };
  const unresolved = new Set<string>();
  const shadow = { miss: 0, match: 0, mismatch: 0 };
  const exec = execTimings ? createExecObservations() : undefined;

  return {
    snapshot: (): NodeSnapshot => ({
      counters: { ...counters },
      phases: structuredClone(phases),
      ...(exec === undefined ? {} : { exec: exec.snapshot() }),
      ...(shadowsChecks ? { checkCache: { ...shadow } } : {}),
    }),
    increment: (counter, by = 1): void => {
      counters[counter] += by;
    },
    recordExec: (timing): void => {
      exec?.record(timing);
    },
    recordShadow: (outcome): void => {
      shadow[outcome] += 1;
    },
    start: (phase): (() => void) => {
      const started = performance.now();
      return (): void => {
        const ms = performance.now() - started;
        const previous = phases[phase];
        phases[phase] = {
          count: previous.count + 1,
          totalMs: previous.totalMs + ms,
          maxMs: Math.max(previous.maxMs, ms),
        };
      };
    },
    cleanup: (pool, slot, { cleaned, retire }): void => {
      const key = JSON.stringify([pool, slot]);
      if ((!cleaned || retire !== undefined) && !unresolved.has(key)) counters.leakedSlots += 1;
      if (cleaned) unresolved.delete(key);
      else unresolved.add(key);
    },
    unresolvedCleanupCount: (): number => unresolved.size,
  };
}
