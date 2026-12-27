import type { ManifestEntry } from "@cell/contract";

import { type ArchiveEntry, type LeaseState, WorkspaceSync } from "@cell/executor";
import { expect, test } from "bun:test";

import type { ContentFiles } from "../src/content-files.js";

import { nodeContentFiles } from "../src/content-files.js";
import { leaseContentStore } from "../src/content-lease.js";
import { blob, contentFixture } from "./content-fixture.js";

const active = (): LeaseState => ({ state: "active", expiresAt: 10_000 });

function file(path: string, text: string): ManifestEntry {
  const { sha256, size } = blob(text);
  return { path, type: "file", size, mtime: 2000, mode: 0o644, sha256 };
}

function archived(path: string, text: string): ArchiveEntry {
  const { size, data } = blob(text);
  return { path, type: "file", size, mtime: "2.000", mode: 0o644, data, sparse: false };
}

function workspaceSync(content: ReturnType<typeof leaseContentStore>): WorkspaceSync {
  let id = 0;
  return WorkspaceSync.restore(
    { manifest: [], ready: true },
    {
      now: () => 0,
      nextId: () => `plan${String(++id)}`,
      applier: { removeEntries: () => Promise.resolve(), installEntries: () => Promise.resolve() },
      publish: () => Promise.resolve({ commit: () => true }),
      content,
    },
  );
}

// The first blob write of the given size waits on the returned gate; started resolves once it has.
function gatedWrite(size: number): {
  files: Partial<ContentFiles>;
  started: Promise<undefined>;
  open(): void;
} {
  const started = Promise.withResolvers<undefined>();
  const gate = Promise.withResolvers<undefined>();
  let gated = false;
  return {
    files: {
      write: async (path, data): Promise<void> => {
        await nodeContentFiles.write(path, data);
        if (gated || data.byteLength !== size) return;
        gated = true;
        started.resolve(undefined);
        await gate.promise;
      },
    },
    started: started.promise,
    open: (): void => {
      gate.resolve(undefined);
    },
  };
}

function reader(entries: ArchiveEntry[]): {
  read(): Promise<{ entries: ArchiveEntry[]; bytes: number }>;
} {
  return { read: () => Promise.resolve({ entries, bytes: 1024 }) };
}

// Kills: releasing the plan's pin before the published manifest's store-supplied blobs are
// retained, so a collection that runs while a large upload is still being recorded deletes them.
test("a collection during a slow upload record keeps the supplied blobs of the published manifest", async () => {
  const large = "large upload ".repeat(64);
  const gate = gatedWrite(blob(large).size);
  await using f = await contentFixture(gate.files);
  const kept = blob("kept");
  await f.store.upload("client-a", "check", kept, kept.data);
  const content = leaseContentStore(f.store, "client-a", "check", "lease-1");
  const sync = workspaceSync(content);
  const plan = await sync.plan("lease-1", active, [file("a", large), file("k", "kept")]);
  expect(plan.need).toEqual(["a"]);
  const applying = sync.apply(
    "lease-1",
    active,
    new AbortController().signal,
    plan.planId,
    1024,
    reader([archived("a", large)]),
  );
  await gate.started;
  await f.store.collect();
  gate.open();
  await applying;
  expect(f.store.findMissing("client-a", "check", [kept, blob(large)])).toEqual([]);
  await f.store.collect();
  expect(f.store.findMissing("client-a", "check", [kept, blob(large)])).toEqual([]);
});

// Kills: an upload recorded for a superseded apply keeping a hold under the lease's workspace
// holder, so bytes no published manifest references cannot be collected until the lease ends.
test("an upload recorded after a newer apply published is left collectable", async () => {
  const alpha = "alpha upload";
  const gate = gatedWrite(blob(alpha).size);
  await using f = await contentFixture(gate.files);
  const content = leaseContentStore(f.store, "client-a", "check", "lease-1");
  const sync = workspaceSync(content);
  const signal = new AbortController().signal;
  const first = await sync.plan("lease-1", active, [file("a", alpha)]);
  const applying = sync.apply(
    "lease-1",
    active,
    signal,
    first.planId,
    1024,
    reader([archived("a", alpha)]),
  );
  await gate.started;
  const second = await sync.plan("lease-1", active, [file("b", "bravo")]);
  await sync.apply(
    "lease-1",
    active,
    signal,
    second.planId,
    1024,
    reader([archived("b", "bravo")]),
  );
  gate.open();
  await applying;
  await f.store.collect();
  expect(f.store.findMissing("client-a", "check", [blob(alpha), blob("bravo")])).toEqual([
    { sha256: blob(alpha).sha256, size: blob(alpha).size },
  ]);
});
