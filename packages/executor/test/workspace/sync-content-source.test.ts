import type { ManifestEntry } from "@cell/contract";

import {
  type ArchiveEntry,
  type ArchiveReader,
  type ContentPin,
  type ContentPlacements,
  type LeaseState,
  type SuppliedContent,
  type WorkspaceApplier,
  type WorkspaceContentStore,
  WorkspaceSync,
} from "@cell/executor";
import { expect, test } from "bun:test";
import { createHash } from "node:crypto";

const encoder = new TextEncoder();
const lease = "lease";
const active = (): LeaseState => ({ state: "active", expiresAt: 10_000 });

function sha(text: string): string {
  return createHash("sha256").update(encoder.encode(text)).digest("hex");
}

function file(path: string, text: string): ManifestEntry {
  const size = encoder.encode(text).length;
  return { path, type: "file", size, mtime: 2000, mode: 0o644, sha256: sha(text) };
}

function archived(path: string, text: string): ArchiveEntry {
  const data = encoder.encode(text);
  return {
    path,
    type: "file",
    size: data.length,
    mtime: "2.000",
    mode: 0o644,
    data,
    sparse: false,
  };
}

function reader(entries: ArchiveEntry[]): ArchiveReader {
  return { read: () => Promise.resolve({ entries, bytes: 1024 }) };
}

interface Store extends WorkspaceContentStore {
  readonly placements: ContentPlacements[];
  readonly events: string[];
}

/** A store holding the texts. `source` decides which file, if any, it offers for a digest. */
function store(texts: readonly string[], source?: (sha256: string) => string | undefined): Store {
  const blobs = new Map(texts.map((text) => [sha(text), encoder.encode(text)]));
  const placements: ContentPlacements[] = [];
  const events: string[] = [];
  return {
    placements,
    events,
    pin(wanted): ContentPin {
      return {
        held: new Set(wanted.filter(({ sha256 }) => blobs.has(sha256)).map(({ sha256 }) => sha256)),
        read: (sha256): Promise<Uint8Array> =>
          Promise.resolve(blobs.get(sha256) ?? new Uint8Array()),
        ...(source === undefined ? {} : { source }),
        release: (): void => {
          events.push("release");
        },
      };
    },
    ingest: () => Promise.resolve({ release: () => Promise.resolve() }),
    retain: () => Promise.resolve(),
    busy: () => (): void => undefined,
    placed(counts): void {
      placements.push(counts);
      events.push("placed");
    },
  };
}

interface Applied {
  readonly entries: readonly ArchiveEntry[];
  readonly supplied: SuppliedContent | undefined;
  /** How many arguments the applier was called with. */
  readonly arity: number;
}

function workspace(
  content: WorkspaceContentStore,
  applier: (applied: Applied[]) => WorkspaceApplier,
): { sync: WorkspaceSync; applied: Applied[] } {
  let id = 0;
  const applied: Applied[] = [];
  const sync = WorkspaceSync.restore(
    { manifest: [], ready: true },
    {
      now: () => 0,
      nextId: () => `plan${String(++id)}`,
      applier: applier(applied),
      publish: () => Promise.resolve({ commit: () => true }),
      content,
    },
  );
  return { sync, applied };
}

/** An applier that installs in two steps and reports `reflinked` of the files it was offered. */
function installing(reflinked?: number, fail = false) {
  return (applied: Applied[]): WorkspaceApplier => ({
    removeEntries: () => Promise.resolve(),
    installEntries(...args): Promise<void> {
      const [entries, , supplied] = args;
      applied.push({ entries, supplied, arity: args.length });
      if (reflinked !== undefined) supplied?.placed(reflinked);
      return fail ? Promise.reject(new Error("disk full")) : Promise.resolve();
    },
  });
}

/** An applier that applies a batch and reports every file it was offered as shared. */
function batching(applied: Applied[]): WorkspaceApplier {
  return {
    removeEntries: () => Promise.resolve(),
    installEntries: () => Promise.resolve(),
    async applyBatch(...args): Promise<void> {
      const [, entries, signal, prepare, supplied] = args;
      applied.push({ entries, supplied, arity: args.length });
      const publication = await prepare(signal);
      await publication.commit(signal);
      supplied?.placed(supplied.sources.size);
    },
  };
}

const manifest = [file("a", "alpha"), file("b", "bravo"), file("c", "charlie")];
const offered = (sha256: string): string => `/store/${sha256}`;

async function apply(sync: WorkspaceSync): Promise<unknown> {
  const plan = await sync.plan(lease, active, manifest);
  expect(plan.need).toEqual(["a"]);
  const signal = new AbortController().signal;
  return await sync
    .apply(lease, active, signal, plan.planId, 1024, reader([archived("a", "alpha")]))
    .catch((error: unknown) => error);
}

// Kills: dropping the store's file on the way to the applier, offering one for an uploaded entry,
// or keying it by anything but the entry's path and planned digest. The bytes stay on every entry,
// so an applier that cannot clone installs exactly what it did before.
test("supplied files reach the applier with the store's file and the planned digest", async () => {
  const content = store(["bravo", "charlie"], offered);
  const { sync, applied } = workspace(content, installing(1));
  expect(await apply(sync)).toEqual({ applied: 1, bytes: 1024 });
  expect(applied).toHaveLength(1);
  expect(applied[0]?.entries).toEqual([
    archived("a", "alpha"),
    archived("b", "bravo"),
    archived("c", "charlie"),
  ]);
  expect([...(applied[0]?.supplied?.sources ?? [])]).toEqual([
    ["b", { file: offered(sha("bravo")), sha256: sha("bravo") }],
    ["c", { file: offered(sha("charlie")), sha256: sha("charlie") }],
  ]);
});

// Kills: losing the applier's report, counting a file the applier wrote as shared, or telling the
// store before the snapshot is published and while the plan's pin could already be released.
test("the store is told how many supplied files shared extents and how many were copied", async () => {
  const content = store(["bravo", "charlie"], offered);
  const { sync } = workspace(content, installing(1));
  await apply(sync);
  expect(content.placements).toEqual([{ reflink: 1, copy: 1 }]);
  expect(content.events).toEqual(["placed", "release"]);
  const batched = store(["bravo", "charlie"], offered);
  await apply(workspace(batched, batching).sync);
  expect(batched.placements).toEqual([{ reflink: 2, copy: 0 }]);
});

// Kills: trusting an applier's count beyond what it was offered, or treating a missing report as
// shared: a file is counted as shared only when the applier said so.
test.each([
  [undefined, 0],
  [0, 0],
  [7, 2],
  [-1, 0],
  [1.5, 0],
])("an applier report of %p counts %p of two offered files as shared", async (report, reflink) => {
  const content = store(["bravo", "charlie"], offered);
  await apply(workspace(content, installing(report)).sync);
  expect(content.placements).toEqual([{ reflink, copy: 2 - reflink }]);
});

// Kills: passing an offer when the store offers no file, which would change what a store without
// the option, and every applier written before it, is called with.
test("a store that offers no file leaves the applier's arguments as they were", async () => {
  for (const source of [undefined, (): undefined => undefined]) {
    const content = store(["bravo", "charlie"], source);
    const stepped = workspace(content, installing(2));
    await apply(stepped.sync);
    expect(stepped.applied.map(({ arity, supplied }) => [arity, supplied])).toEqual([
      [2, undefined],
    ]);
    const batched = workspace(store(["bravo", "charlie"], source), batching);
    await apply(batched.sync);
    expect(batched.applied.map(({ arity }) => arity)).toEqual([4]);
    expect(content.placements).toEqual([]);
  }
});

// Kills: failing the apply, or offering half a batch, when the store cannot name a file: the
// lookup is only a saving, and the verified bytes are already in hand.
test("a store that fails to name its file for a blob costs only that file's clone", async () => {
  const content = store(["bravo", "charlie"], (sha256) => {
    if (sha256 === sha("bravo")) throw new Error("index unavailable");
    return offered(sha256);
  });
  const { sync, applied } = workspace(content, batching);
  expect(await apply(sync)).toEqual({ applied: 1, bytes: 1024 });
  expect([...(applied[0]?.supplied?.sources.keys() ?? [])]).toEqual(["c"]);
  expect(content.placements).toEqual([{ reflink: 1, copy: 0 }]);
});

// Kills: reporting placements for an apply that did not publish, so the counts an operator reads
// include files that never reached a ready workspace.
test("a failed apply reports no placement", async () => {
  const content = store(["bravo", "charlie"], offered);
  const { sync } = workspace(content, installing(2, true));
  expect(await apply(sync)).toMatchObject({ message: "disk full" });
  expect(content.placements).toEqual([]);
  expect(content.events).toEqual(["release"]);
});
