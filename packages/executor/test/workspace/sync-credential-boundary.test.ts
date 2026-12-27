import type { ManifestEntry } from "@cell/contract";

import {
  type ArchiveEntry,
  type ArchiveReader,
  type LeaseState,
  SyncReject,
  WorkspaceSync,
} from "@cell/executor";
import { expect, test } from "bun:test";
import { createHash } from "node:crypto";

const scanChunkBytes = 16 * 1024;

async function failure(operation: Promise<unknown>): Promise<unknown> {
  try {
    await operation;
    return undefined;
  } catch (error) {
    return error;
  }
}

function ascii(text: string): Uint8Array {
  const bytes = new Uint8Array(text.length);
  for (let index = 0; index < text.length; index += 1) {
    bytes[index] = text.charCodeAt(index);
  }
  return bytes;
}

// Kills: scanning sync payloads as disjoint chunks or omitting the credential scan during apply validation.
test("sync apply rejects a credential crossing the scan chunk boundary", async () => {
  const marker = "github_pat_" + "A".repeat(20);
  const payload = new Uint8Array(scanChunkBytes + marker.length);
  payload.set(ascii(marker), scanChunkBytes - 3);
  const manifest: ManifestEntry = {
    path: "payload",
    type: "file",
    size: payload.length,
    mtime: 1000,
    mode: 0o644,
    sha256: createHash("sha256").update(payload).digest("hex"),
  };
  const entry: ArchiveEntry = {
    path: "payload",
    type: "file",
    size: payload.length,
    mtime: "1",
    mode: 0o644,
    data: payload,
    sparse: false,
  };
  let installs = 0;
  const sync = new WorkspaceSync(
    () => 0,
    () => "plan",
    {
      removeEntries: (): Promise<void> => Promise.resolve(),
      installEntries: (): Promise<void> => {
        installs += 1;
        return Promise.resolve();
      },
    },
    () => Promise.resolve({ commit: () => true }),
    [],
    true,
  );
  const leaseState = (): LeaseState => ({ state: "active", expiresAt: 100 });
  const plan = await sync.plan("lease", leaseState, [manifest]);
  const reader: ArchiveReader = {
    read: () => Promise.resolve({ bytes: payload.length, entries: [entry] }),
  };
  expect(
    await failure(
      sync.apply(
        "lease",
        leaseState,
        new AbortController().signal,
        plan.planId,
        payload.length,
        reader,
      ),
    ),
  ).toBeInstanceOf(SyncReject);
  expect(installs).toBe(0);
});
