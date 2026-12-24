import type { ClientContentStore } from "./content-store.js";

/** The most blobs one scheduled pass unlinks; the rest wait for the next pass. */
export const CONTENT_COLLECTION_BATCH = 256;

export interface ContentCollectionSchedule {
  /** Resolves once no pass is running; after the signal aborts, no new pass starts. */
  settled(): Promise<void>;
}

/**
 * Collect unreferenced blobs every `intervalS` seconds, one bounded pass at a time. A pass that
 * meets an open sync busy window is skipped, not queued, and a failed pass is reported and retried
 * on the next tick, so collection never adds work to an apply.
 */
export function scheduleContentCollection(
  store: ClientContentStore,
  intervalS: number,
  signal: AbortSignal,
): ContentCollectionSchedule {
  let running: Promise<void> | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const pass = async (): Promise<void> => {
    try {
      await store.collectWhenIdle({ limit: CONTENT_COLLECTION_BATCH });
    } catch (error) {
      console.error("content collection failed", error);
    }
  };
  const arm = (): void => {
    if (signal.aborted) return;
    timer = setTimeout(() => {
      running = pass().finally(() => {
        running = undefined;
        arm();
      });
    }, intervalS * 1000);
    timer.unref();
  };
  signal.addEventListener(
    "abort",
    () => {
      clearTimeout(timer);
    },
    { once: true },
  );
  arm();
  return {
    settled: async (): Promise<void> => {
      await running;
    },
  };
}
