export type NodeCounters = Readonly<{
  /** Startup inventory units without an active lease after reconciliation. */
  orphanUnits: number;
  /** Distinct pool/slot incidents of unproven termination or retirement; retries count once. */
  leakedSlots: number;
  /** Decoded sync requests with a reject or quota outcome; excludes terminal lease states. */
  syncRejects: number;
  /** Requests refused by header, duplicate-key, body framing or archive decode guards. */
  decodeGuardTrips: number;
}>;

type Phase = "stateOpen" | "workspaceRecovery" | "request" | "sweep" | "shutdown";
export type NodePhaseTiming = Readonly<{ count: number; totalMs: number; maxMs: number }>;
export type NodeSnapshot = Readonly<{
  counters: NodeCounters;
  phases: Readonly<Record<Phase, NodePhaseTiming>>;
}>;

function emptyTiming(): NodePhaseTiming {
  return { count: 0, totalMs: 0, maxMs: 0 };
}

export function createObservations(): {
  snapshot(): NodeSnapshot;
  increment(counter: keyof NodeCounters, by?: number): void;
  start(phase: Phase): () => void;
  cleanup(pool: string, slot: string, stopped: { cleaned: boolean; retire?: string }): void;
  unresolvedCleanupCount(): number;
} {
  const counters = { orphanUnits: 0, leakedSlots: 0, syncRejects: 0, decodeGuardTrips: 0 };
  const phases = {
    stateOpen: emptyTiming(),
    workspaceRecovery: emptyTiming(),
    request: emptyTiming(),
    sweep: emptyTiming(),
    shutdown: emptyTiming(),
  };
  const unresolved = new Set<string>();

  return {
    snapshot: (): NodeSnapshot => ({ counters: { ...counters }, phases: structuredClone(phases) }),
    increment: (counter, by = 1): void => {
      counters[counter] += by;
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
