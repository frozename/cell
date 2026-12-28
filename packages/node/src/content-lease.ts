import type { SandboxKind } from "@cell/contract";

import {
  type ContentBlob,
  type ContentHold,
  type ContentPin,
  WorkPacer,
  type WorkspaceContentStore,
} from "@cell/executor";
import { randomBytes } from "node:crypto";
import { setImmediate } from "node:timers/promises";

import { ContentStoreRefusal } from "./content-refusal.js";
import { type ClientContentStore, HOLD_BATCH } from "./content-store.js";

function skipFull(error: unknown): undefined {
  if (error instanceof ContentStoreRefusal && error.code === "store-full") return undefined;
  throw error;
}

/** One lease's view of the content store. */
export interface LeaseContentStore extends WorkspaceContentStore {
  /**
   * Records nothing more for the lease: an ingest that runs ends with the file it is storing. The
   * lease keeps its holds, which its runtime may still read from until it has stopped.
   */
  stop(): void;
  /** Stops, and drops every hold the lease took. Call it once the lease's runtime has stopped. */
  close(): Promise<void>;
}

/**
 * The holds of a lease's published manifest. A new set is held under a holder of its own, a batch
 * of blobs per turn of the event loop, and only once it is complete does the earlier set go in the
 * same way. A blob in both sets therefore has a holder at every moment, and so does one after a
 * step that failed: what the earlier holders still hold goes with the next set that completes.
 */
class WorkspaceHolds {
  private readonly pin: (blobs: readonly ContentBlob[], holder: string) => unknown;
  private readonly release: (holder: string) => Promise<void>;
  private readonly live: () => boolean;
  /** Every holder that may have references, oldest first. */
  private holders: string[] = [];
  private sets = 0;
  private last: Promise<void> = Promise.resolve();

  constructor(
    pin: (blobs: readonly ContentBlob[], holder: string) => unknown,
    release: (holder: string) => Promise<void>,
    live: () => boolean,
  ) {
    this.pin = pin;
    this.release = release;
    this.live = live;
  }

  /** Sets are taken in the order of the calls, so the latest call's set is the one that stays. */
  replace(blobs: readonly ContentBlob[]): Promise<void> {
    const replaced = this.last.then(() => this.take(blobs));
    this.last = replaced.catch(() => undefined);
    return replaced;
  }

  private async take(blobs: readonly ContentBlob[]): Promise<void> {
    this.sets += 1;
    const next = `workspace:${String(this.sets)}`;
    const earlier = this.holders;
    this.holders = [...earlier, next];
    for (let start = 0; start < blobs.length; start += HOLD_BATCH) {
      if (start > 0) await setImmediate();
      // The scope's release took, or is taking, every hold of an ended lease.
      if (!this.live()) return;
      this.pin(blobs.slice(start, start + HOLD_BATCH), next);
    }
    for (const holder of earlier) {
      await this.release(holder);
      this.holders = this.holders.filter((name) => name !== holder);
    }
  }
}

export function leaseContentStore(
  store: ClientContentStore,
  client: string,
  kind: SandboxKind,
  leaseId: string,
  reserve?: WorkspaceContentStore["reserve"],
): LeaseContentStore {
  const lifetime = { closed: false };
  // Keeps the blobs of the lease's published manifest while the lease lives.
  const workspace = new WorkspaceHolds(
    (blobs, holder) =>
      store.pin(client, kind, blobs, { holder: `${holder}:${leaseId}`, scope: leaseId }),
    (holder) => store.releaseHolder(client, kind, `${holder}:${leaseId}`),
    () => !lifetime.closed,
  );
  return {
    ...(reserve === undefined ? {} : { reserve }),
    pin(blobs: readonly ContentBlob[]): ContentPin {
      const holder = { holder: `plan:${randomBytes(12).toString("hex")}`, scope: leaseId };
      const held = store.pin(client, kind, blobs, holder);
      let released = false;
      return {
        held,
        read: (sha256: string): Promise<Uint8Array> => store.read(client, kind, sha256),
        // Names nothing unless the store was opened to place by reflink.
        source: (sha256: string): string | undefined => store.source(client, kind, sha256),
        release(): void {
          if (released) return;
          released = true;
          store.release(client, kind, holder.holder);
        },
      };
    },
    async ingest(blobs): Promise<ContentHold> {
      // Each ingest holds its uploads under its own holder, so a record that turns out stale
      // releases exactly what it stored and leaves the workspace holder's set as it was.
      const holder = { holder: `ingest:${randomBytes(12).toString("hex")}`, scope: leaseId };
      const hold = {
        release: (): Promise<void> => store.releaseHolder(client, kind, holder.holder),
      };
      // A blob the store has already waits for no file, and the hash of one below a MiB does not
      // yield either, so the loop has to yield by itself for the bytes that were hashed.
      const pacer = new WorkPacer(() => undefined);
      let refused = 0;
      try {
        for (const { sha256, size, data } of blobs) {
          // Recording runs outside the busy window, so the lease may end during any upload. The
          // upload in hand finishes, and the hold it took goes with the others below.
          if (lifetime.closed) break;
          // A blob the cap refuses holds nothing, and a smaller later blob may still fit.
          const outcome = await store
            .upload(client, kind, { sha256, size }, data, holder)
            .catch(skipFull);
          if (outcome === undefined) refused += 1;
          await pacer.spend(size);
        }
      } catch (error) {
        await hold.release();
        throw error;
      }
      // The refusals are swallowed here, so this line is the only sign that the cap is too small
      // for what clients upload. One line an ingest, counts only: never a digest or a path.
      if (refused > 0) {
        console.error(
          `Content store cap refused ${String(refused)} of ${String(blobs.length)} uploaded blobs`,
        );
      }
      if (lifetime.closed) await hold.release();
      return hold;
    },
    retain: (blobs): Promise<void> => workspace.replace(blobs),
    busy(): () => void {
      return store.busyWindow();
    },
    placed(placements): void {
      store.placed(placements);
      // The installed files are the same either way; this line and the snapshot's counts are how
      // an operator learns that the filesystem did not share extents. One line an apply, counts
      // only: never a digest or a path.
      if (placements.copy > 0) {
        const offered = placements.reflink + placements.copy;
        console.error(
          `Content store copied ${String(placements.copy)} of ${String(offered)} supplied files it offered for a clone`,
        );
      }
    },
    stop(): void {
      lifetime.closed = true;
    },
    async close(): Promise<void> {
      lifetime.closed = true;
      await store.releaseScope(client, kind, leaseId);
    },
  };
}
