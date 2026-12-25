import type { ClientContentStore } from "./content-store.js";

import { MAX_CONTENT_COLLECT_INTERVAL_S } from "./content-config.js";

/**
 * The most blobs one scheduled pass unindexes, and the most files it unlinks, counting files an
 * earlier pass left recorded; the rest wait for the next pass.
 */
export const CONTENT_COLLECTION_BATCH = 256;

/**
 * The most indexed blobs one scheduled pass examines, held ones included. The next pass starts
 * after them, so a long run of held blobs costs a pass its turn and never a read of the whole index.
 */
export const CONTENT_COLLECTION_SCAN = 4096;

export interface ContentCollectionSchedule {
  /** Resolves once no pass is running; after the signal aborts, no new pass starts. */
  settled(): Promise<void>;
}

/**
 * Collect unreferenced blobs every `intervalS` seconds, one bounded pass at a time. A pass that
 * meets an open sync busy window is skipped, not queued, and a failed pass is reported and retried
 * on the next tick. A pass that runs shares the event loop with every lease, so the blobs it
 * examines, unindexes and unlinks are all bounded and its cost does not grow with the index.
 * `intervalS` is a positive integer of at most MAX_CONTENT_COLLECT_INTERVAL_S; anything else is a
 * RangeError, since the runtime clamps a longer timer to 1 ms.
 */
export function scheduleContentCollection(
  store: ClientContentStore,
  intervalS: number,
  signal: AbortSignal,
): ContentCollectionSchedule {
  if (
    !Number.isSafeInteger(intervalS) ||
    intervalS <= 0 ||
    intervalS > MAX_CONTENT_COLLECT_INTERVAL_S
  ) {
    throw new RangeError(
      `Content collection interval must be a positive integer of at most ${String(MAX_CONTENT_COLLECT_INTERVAL_S)} seconds`,
    );
  }
  let running: Promise<void> | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const pass = async (): Promise<void> => {
    try {
      await store.collectWhenIdle({
        limit: CONTENT_COLLECTION_BATCH,
        scan: CONTENT_COLLECTION_SCAN,
      });
    } catch {
      // A fixed line: the error's message can carry store-root paths.
      console.error("Content collection pass failed");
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
