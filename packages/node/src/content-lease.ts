import type { SandboxKind } from "@cell/contract";
import type { ContentBlob, ContentPin, WorkspaceContentStore } from "@cell/executor";

import { randomBytes } from "node:crypto";

import type { ClientContentStore } from "./content-store.js";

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
        release(): void {
          if (released) return;
          released = true;
          store.release(client, kind, holder.holder);
        },
      };
    },
    async ingest(blobs): Promise<void> {
      for (const { sha256, size, data } of blobs) {
        await store.upload(client, kind, { sha256, size }, data, workspace);
        // Recording runs outside the busy window, so the lease may close mid-upload; the hold that
        // upload took must not outlive it, and nothing more is recorded for it.
        if (lifetime.closed) {
          store.releaseScope(client, kind, leaseId);
          return;
        }
      }
    },
    retain(blobs): void {
      store.retain(client, kind, blobs, workspace);
    },
    close(): void {
      lifetime.closed = true;
      store.releaseScope(client, kind, leaseId);
    },
  };
}
