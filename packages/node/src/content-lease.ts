import type { SandboxKind } from "@cell/contract";
import type { ContentBlob, ContentHold, ContentPin, WorkspaceContentStore } from "@cell/executor";

import { randomBytes } from "node:crypto";

import type { ClientContentStore } from "./content-store.js";

import { ContentStoreRefusal } from "./content-refusal.js";

function skipFull(error: unknown): undefined {
  if (error instanceof ContentStoreRefusal && error.code === "store-full") return undefined;
  throw error;
}

/** One lease's view of the content store; close() drops every hold the lease took. */
export interface LeaseContentStore extends WorkspaceContentStore {
  close(): void;
}

export function leaseContentStore(
  store: ClientContentStore,
  client: string,
  kind: SandboxKind,
  leaseId: string,
): LeaseContentStore {
  // The workspace holder keeps the blobs of the lease's published manifest while the lease lives.
  const workspace = { holder: `workspace:${leaseId}`, scope: leaseId };
  const lifetime = { closed: false };
  return {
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
        release(): void {
          store.release(client, kind, holder.holder);
        },
      };
      let refused = 0;
      try {
        for (const { sha256, size, data } of blobs) {
          // A blob the cap refuses holds nothing, and a smaller later blob may still fit.
          const outcome = await store
            .upload(client, kind, { sha256, size }, data, holder)
            .catch(skipFull);
          if (outcome === undefined) refused += 1;
          // Recording runs outside the busy window, so the lease may close mid-upload; nothing
          // more is recorded for it and the hold that upload took must not outlive it.
          if (lifetime.closed) break;
        }
      } catch (error) {
        hold.release();
        throw error;
      }
      // The refusals are swallowed here, so this line is the only sign that the cap is too small
      // for what clients upload. One line an ingest, counts only: never a digest or a path.
      if (refused > 0) {
        console.error(
          `Content store cap refused ${String(refused)} of ${String(blobs.length)} uploaded blobs`,
        );
      }
      if (lifetime.closed) hold.release();
      return hold;
    },
    retain(blobs): void {
      if (lifetime.closed) return;
      store.retain(client, kind, blobs, workspace);
    },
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
    close(): void {
      lifetime.closed = true;
      store.releaseScope(client, kind, leaseId);
    },
  };
}
