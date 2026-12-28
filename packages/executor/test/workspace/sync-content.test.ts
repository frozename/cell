import type { ManifestEntry, SyncPlanResponse } from "@cell/contract";

import {
  type ArchiveEntry,
  type ArchiveReader,
  type ContentBlob,
  type ContentHold,
  type ContentPin,
  type LeaseState,
  SyncQuota,
  SyncUnavailable,
  type WorkspaceContentStore,
  WorkspaceSync,
} from "@cell/executor";
import { expect, test } from "bun:test";
import { createHash } from "node:crypto";

const encoder = new TextEncoder();
const lease = "lease";
const active = (): LeaseState => ({ state: "active", expiresAt: 10_000 });

function sha(data: Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}

function file(path: string, text: string, mode = 0o644): ManifestEntry {
  const data = encoder.encode(text);
  return { path, type: "file", size: data.length, mtime: 2000, mode, sha256: sha(data) };
}

function archived(path: string, text: string, mode = 0o644): ArchiveEntry {
  const data = encoder.encode(text);
  return { path, type: "file", size: data.length, mtime: "2.000", mode, data, sparse: false };
}

function reader(entries: ArchiveEntry[], bytes = 1024): ArchiveReader {
  return { read: () => Promise.resolve({ entries, bytes }) };
}

interface FakeStore extends WorkspaceContentStore {
  readonly blobs: Map<string, Uint8Array>;
  readonly pinned: ContentBlob[][];
  readonly releases: number[];
  readonly ingested: string[];
  readonly retained: ContentBlob[][];
  /** Every pin release, ingest-hold release and retain, in order. */
  readonly events: string[];
  failPin?: boolean;
  failIngest?: boolean;
  corrupt?: boolean;
}

function fakeStore(texts: readonly string[] = []): FakeStore {
  const blobs = new Map<string, Uint8Array>(
    texts.map((text) => [sha(encoder.encode(text)), encoder.encode(text)]),
  );
  let pins = 0;
  const store: FakeStore = {
    blobs,
    pinned: [],
    releases: [],
    ingested: [],
    retained: [],
    events: [],
    pin(wanted): ContentPin {
      if (store.failPin === true) throw new Error("store unavailable");
      store.pinned.push([...wanted]);
      const id = ++pins;
      return {
        held: new Set(wanted.filter(({ sha256 }) => blobs.has(sha256)).map(({ sha256 }) => sha256)),
        read: (sha256): Promise<Uint8Array> => {
          const data = blobs.get(sha256) ?? new Uint8Array();
          return Promise.resolve(store.corrupt === true ? encoder.encode("tampered") : data);
        },
        release: (): void => {
          store.releases.push(id);
          store.events.push(`release pin ${String(id)}`);
        },
      };
    },
    ingest(uploaded): Promise<ContentHold> {
      if (store.failIngest === true) return Promise.reject(new Error("disk full"));
      for (const { sha256, data } of uploaded) {
        store.ingested.push(sha256);
        blobs.set(sha256, data);
      }
      return Promise.resolve({
        release: (): Promise<void> => {
          store.events.push("release ingest");
          return Promise.resolve();
        },
      });
    },
    retain(kept): Promise<void> {
      store.retained.push([...kept]);
      store.events.push(`retain ${String(kept.length)}`);
      return Promise.resolve();
    },
    busy(): () => void {
      store.events.push("busy");
      return (): void => {
        store.events.push("idle");
      };
    },
  };
  return store;
}

function workspace(
  content?: WorkspaceContentStore,
  remainingStorage?: () => number,
): { sync: WorkspaceSync; installed: ArchiveEntry[][]; marks: string[] } {
  let id = 0;
  const installed: ArchiveEntry[][] = [];
  const marks: string[] = [];
  const sync = WorkspaceSync.restore(
    { manifest: [], ready: true },
    {
      now: () => 0,
      nextId: () => `plan${String(++id)}`,
      applier: {
        removeEntries: () => Promise.resolve(),
        installEntries(entries): Promise<void> {
          installed.push([...entries]);
          return Promise.resolve();
        },
      },
      publish: () => Promise.resolve({ commit: () => true }),
      beforeMutation: (marked): number => {
        marks.push(marked);
        return marks.length;
      },
      ...(remainingStorage === undefined ? {} : { remainingStorage }),
      ...(content === undefined ? {} : { content }),
    },
  );
  return { sync, installed, marks };
}

const manifest = [file("a", "alpha"), file("b", "bravo", 0o755), file("c", "charlie")];

// Kills: planning without consulting the store, or omitting a needed file the store does not hold.
test("FindMissing planning asks only for files whose digest the client's store lacks", async () => {
  const store = fakeStore(["bravo"]);
  const { sync, installed } = workspace(store);
  const plan = await sync.plan(lease, active, manifest);
  expect(plan.need).toEqual(["a", "c"]);
  expect(store.pinned).toEqual([
    [
      { sha256: sha(encoder.encode("alpha")), size: 5 },
      { sha256: sha(encoder.encode("charlie")), size: 7 },
      { sha256: sha(encoder.encode("bravo")), size: 5 },
    ],
  ]);
  const reply = await sync.apply(
    lease,
    active,
    new AbortController().signal,
    plan.planId,
    1024,
    reader([archived("a", "alpha"), archived("c", "charlie")]),
  );
  expect(reply).toEqual({ applied: 2, bytes: 1024 });
  // The supplied file is installed in path order with its planned mode and mtime.
  expect(installed).toEqual([
    [archived("a", "alpha"), archived("b", "bravo", 0o755), archived("c", "charlie")],
  ]);
  expect(store.ingested).toEqual([sha(encoder.encode("alpha")), sha(encoder.encode("charlie"))]);
  expect(store.retained).toHaveLength(2);
  expect(store.retained[1]?.map(({ size }) => size)).toEqual([5, 7, 5]);
  expect(store.releases).toEqual([1]);
  // The published set is retained before the pin goes, and again once the uploads are stored.
  // Collection waits out the busy window, which ends only once the pin is released; recording the
  // uploads runs after it.
  expect(store.events).toEqual([
    "busy",
    "retain 3",
    "release pin 1",
    "idle",
    "retain 3",
    "release ingest",
  ]);
});

// Kills: offering the store one copy of a digest for each uploaded path that has it.
test("an uploaded digest is stored once however many paths have it", async () => {
  const store = fakeStore();
  const { sync } = workspace(store);
  const twice = [file("a", "alpha"), file("b", "alpha")];
  const { planId } = await sync.plan(lease, active, twice);
  const upload = reader([archived("a", "alpha"), archived("b", "alpha")]);
  await sync.apply(lease, active, new AbortController().signal, planId, 1024, upload);
  expect(store.ingested).toEqual([sha(encoder.encode("alpha"))]);
});

// Kills: content planning running without a store, changing the off path's plan or install.
test("without a store the plan and the install are exactly as before", async () => {
  const off = workspace();
  const empty = fakeStore();
  const on = workspace(empty);
  const plain = await off.sync.plan(lease, active, manifest);
  const planned = await on.sync.plan(lease, active, manifest);
  expect(planned).toEqual(plain);
  expect(plain.need).toEqual(["a", "b", "c"]);
  const entries = [archived("a", "alpha"), archived("b", "bravo", 0o755), archived("c", "charlie")];
  const signal = new AbortController().signal;
  await off.sync.apply(lease, active, signal, plain.planId, 1024, reader(entries));
  await on.sync.apply(lease, active, signal, planned.planId, 1024, reader(entries));
  expect(on.installed).toEqual(off.installed);
  // An unproductive pin is released at once rather than held until apply.
  expect(empty.releases).toEqual([1]);
});

// Kills: consulting the store for directories or empty files, which carry no bytes to save.
test("only non-empty files are looked up", async () => {
  const store = fakeStore([""]);
  const { sync } = workspace(store);
  const plan = await sync.plan(lease, active, [
    { path: "d", type: "directory", size: 0, mtime: 0, mode: 0o755 },
    file("d/empty", ""),
  ]);
  expect(plan.need).toEqual(["d", "d/empty"]);
  expect(store.pinned).toEqual([]);
});

// Kills: keeping a superseded plan's pin, which would hold its blobs against collection forever.
test("a replaced plan releases its pin", async () => {
  const store = fakeStore(["alpha"]);
  const { sync } = workspace(store);
  await sync.plan(lease, active, manifest);
  expect(store.releases).toEqual([]);
  await sync.plan(lease, active, manifest);
  expect(store.releases).toEqual([1]);
  sync.invalidate(lease);
  expect(store.releases).toEqual([1, 2]);
});

// Kills: installing store bytes without checking them against the planned digest, or reading
// them only after the workspace was marked unready, so a store-side failure that changed nothing
// still costs a ready workspace its readiness and forces a full re-inspection.
test("supplied bytes that do not match the planned digest are never installed", async () => {
  const store = fakeStore(["bravo"]);
  const { sync, installed, marks } = workspace(store);
  const plan = await sync.plan(lease, active, manifest);
  store.corrupt = true;
  const applying = sync.apply(
    lease,
    active,
    new AbortController().signal,
    plan.planId,
    1024,
    reader([archived("a", "alpha"), archived("c", "charlie")]),
  );
  expect(
    await applying.then(
      () => undefined,
      (error: unknown) => error,
    ),
  ).toBeInstanceOf(SyncUnavailable);
  expect(installed).toEqual([]);
  expect(marks).toEqual([]);
  expect(sync.isReady()).toBe(true);
  expect(sync.requiresInspection()).toBe(false);
  expect(store.releases).toEqual([1]);
  expect(sync.hasPlan(lease, plan.planId)).toBe(false);
});

// Kills: leaving the store's busy window open after a failed apply, which would hold off automatic
// collection for good, or opening one for a plan that never applies.
test("a failed apply still closes the store's busy window and planning opens none", async () => {
  const store = fakeStore(["bravo"]);
  const { sync } = workspace(store);
  const plan = await sync.plan(lease, active, manifest);
  expect(store.events).toEqual([]);
  store.corrupt = true;
  const outcome = await sync
    .apply(
      lease,
      active,
      new AbortController().signal,
      plan.planId,
      1024,
      reader([archived("a", "alpha"), archived("c", "charlie")]),
    )
    .then(
      () => undefined,
      (error: unknown) => error,
    );
  expect(outcome).toBeInstanceOf(SyncUnavailable);
  expect(store.events).toEqual(["busy", "release pin 1", "idle"]);
});

// Kills: letting a store failure fail planning instead of falling back to a full transfer.
test("a failing store costs only the saving", async () => {
  const store = fakeStore(["bravo"]);
  store.failPin = true;
  const { sync } = workspace(store);
  const plan = await sync.plan(lease, active, manifest);
  expect(plan.need).toEqual(["a", "b", "c"]);
  store.failPin = false;
  store.failIngest = true;
  const next = await sync.plan(lease, active, manifest);
  const reply = await sync.apply(
    lease,
    active,
    new AbortController().signal,
    next.planId,
    1024,
    reader([archived("a", "alpha"), archived("c", "charlie")]),
  );
  expect(reply).toEqual({ applied: 2, bytes: 1024 });
  expect(sync.isReady()).toBe(true);
});

// Kills: leaving supplied bytes out of the storage budget, so a store could overfill a workspace.
test("supplied files count against the remaining workspace storage", async () => {
  const store = fakeStore(["charlie"]);
  const { sync, installed } = workspace(store, () => 11);
  const plan = await sync.plan(lease, active, manifest);
  expect(plan.need).toEqual(["a", "b"]);
  const applying = sync.apply(
    lease,
    active,
    new AbortController().signal,
    plan.planId,
    1024,
    reader([archived("a", "alpha"), archived("b", "bravo", 0o755)]),
  );
  expect(
    await applying.then(
      () => undefined,
      (error: unknown) => error,
    ),
  ).toBeInstanceOf(SyncQuota);
  expect(installed).toEqual([]);
});

// Kills: hashing and storing uploaded bytes while the workspace is busy, so a large upload holds
// off every plan, or a slow record of an older apply overwriting a newer apply's retained set.
test("recording uploaded content happens after the busy window and never retains a stale set", async () => {
  const store = fakeStore();
  const gate = Promise.withResolvers<undefined>();
  const started = Promise.withResolvers<undefined>();
  const ingest = store.ingest.bind(store);
  let ingests = 0;
  store.ingest = async (uploaded): Promise<ContentHold> => {
    ingests += 1;
    if (ingests === 1) {
      started.resolve(undefined);
      await gate.promise;
    }
    return await ingest(uploaded);
  };
  const { sync } = workspace(store);
  const signal = new AbortController().signal;
  const first = await sync.plan(lease, active, [file("a", "alpha")]);
  const applying = sync.apply(
    lease,
    active,
    signal,
    first.planId,
    1024,
    reader([archived("a", "alpha")]),
  );
  await started.promise;
  const planned: { second?: SyncPlanResponse } = {};
  expect(async () => {
    planned.second = await sync.plan(lease, active, [file("b", "bravo")]);
  }).not.toThrow();
  const { second } = planned;
  if (second === undefined) throw new Error("no second plan");
  expect(second.need).toEqual(["b"]);
  await sync.apply(lease, active, signal, second.planId, 1024, reader([archived("b", "bravo")]));
  gate.resolve(undefined);
  expect(await applying).toEqual({ applied: 1, bytes: 1024 });
  expect(store.ingested).toEqual([sha(encoder.encode("bravo")), sha(encoder.encode("alpha"))]);
  // The stale record retains nothing after the newer apply's set and releases its own hold.
  expect(store.retained).toEqual([
    [{ sha256: sha(encoder.encode("alpha")), size: 5 }],
    [{ sha256: sha(encoder.encode("bravo")), size: 5 }],
    [{ sha256: sha(encoder.encode("bravo")), size: 5 }],
  ]);
  expect(store.events.at(-1)).toBe("release ingest");
});
