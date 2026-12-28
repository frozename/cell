import type { ManifestEntry } from "@cell/contract";

import {
  type ArchiveEntry,
  type ArchiveReader,
  type ContentPin,
  type LeaseState,
  SyncUnavailable,
  type WorkspaceApplier,
  type WorkspaceContentStore,
  WorkspaceSync,
} from "@cell/executor";
import { expect, test } from "bun:test";
import { createHash } from "node:crypto";

const encoder = new TextEncoder();
const lease = "lease";
const active = (): LeaseState => ({ state: "active", expiresAt: 10_000 });
const empty: ArchiveReader = { read: () => Promise.resolve({ entries: [], bytes: 1024 }) };

function sha(text: string): string {
  return createHash("sha256").update(encoder.encode(text)).digest("hex");
}

function file(path: string, text: string): ManifestEntry {
  const size = encoder.encode(text).length;
  return { path, type: "file", size, mtime: 2000, mode: 0o644, sha256: sha(text) };
}

// Three paths, two digests: 5 + 7 bytes to hold for the 17 installed.
const manifest = [file("a", "alpha"), file("b", "alpha"), file("c", "charlie")];

interface Budget {
  /** Every step in order: "reserve n", "read", "install", "free". */
  readonly events: string[];
  full: boolean;
  corrupt: boolean;
  readonly gate: { read?: Promise<undefined>; install?: Promise<undefined> };
  readonly installed: ArchiveEntry[][];
  readonly sync: WorkspaceSync;
}

function budgeted(applier: Partial<WorkspaceApplier> = {}): Budget {
  const blobs = new Map(["alpha", "charlie"].map((text) => [sha(text), encoder.encode(text)]));
  const events: string[] = [];
  const installed: ArchiveEntry[][] = [];
  const gate: Budget["gate"] = {};
  const content: WorkspaceContentStore = {
    pin: (wanted): ContentPin => ({
      held: new Set(wanted.map(({ sha256 }) => sha256)),
      async read(sha256): Promise<Uint8Array> {
        events.push("read");
        await gate.read;
        const data = blobs.get(sha256) ?? new Uint8Array();
        return state.corrupt ? data.toReversed() : data;
      },
      release: (): void => undefined,
    }),
    ingest: () => Promise.resolve({ release: () => Promise.resolve() }),
    retain: () => Promise.resolve(),
    busy: () => (): void => undefined,
    reserve(bytes): (() => void) | undefined {
      events.push(`reserve ${String(bytes)}`);
      if (state.full) return undefined;
      return (): void => {
        events.push("free");
      };
    },
  };
  let id = 0;
  const sync = WorkspaceSync.restore(
    { manifest: [], ready: true },
    {
      now: () => 0,
      nextId: () => `plan${String(++id)}`,
      applier: {
        removeEntries: () => Promise.resolve(),
        async installEntries(entries): Promise<void> {
          events.push("install");
          installed.push([...entries]);
          await gate.install;
        },
        ...applier,
      },
      publish: () => Promise.resolve({ commit: () => true }),
      content,
    },
  );
  const state: Budget = { events, full: false, corrupt: false, gate, installed, sync };
  return state;
}

async function applied(
  f: Budget,
  planId: string,
  signal = new AbortController().signal,
): Promise<unknown> {
  return await f.sync
    .apply(lease, active, signal, planId, 1024, empty)
    .catch((error: unknown) => error);
}

async function planned(f: Budget): Promise<string> {
  const { planId, need } = await f.sync.plan(lease, active, manifest);
  expect(need).toEqual([]);
  return planId;
}

// Kills: reading a digest once for each path that names it, so what is held grows with the paths
// and passes what was reserved; or reading before the reservation.
test("one digest is reserved and read once and its bytes are shared by every path", async () => {
  const f = budgeted();
  const planId = await planned(f);
  expect(f.sync.suppliedMemory(lease, planId)).toBe(12);
  expect(f.sync.suppliedMemory(lease, "other")).toBe(0);
  expect(await applied(f, planId)).toEqual({ applied: 0, bytes: 1024 });
  expect(f.events).toEqual(["reserve 12", "read", "read", "install", "free"]);
  const [entries = []] = f.installed;
  expect(entries.map(({ path, size }) => [path, size])).toEqual([
    ["a", 5],
    ["b", 5],
    ["c", 7],
  ]);
  expect(entries[1]?.data).toBe(entries[0]?.data ?? new Uint8Array());
});

// Kills: waiting for a budget that is in use, reading without a reservation, or using up the plan
// of a refused apply.
test("an apply whose supplied bytes find no room is refused at once and can be repeated", async () => {
  const f = budgeted();
  const planId = await planned(f);
  f.full = true;
  expect(await applied(f, planId)).toBeInstanceOf(SyncUnavailable);
  expect(f.events).toEqual(["reserve 12"]);
  expect(f.sync.isReady()).toBe(true);
  expect(f.sync.hasPlan(lease, planId)).toBe(true);
  f.full = false;
  expect(await applied(f, planId)).toEqual({ applied: 0, bytes: 1024 });
});

// Kills: keeping the reservation when the store's bytes are refused or the install fails.
test("a failed read and a failed install give the reservation back", async () => {
  const corrupt = budgeted();
  const first = await planned(corrupt);
  corrupt.corrupt = true;
  expect(await applied(corrupt, first)).toBeInstanceOf(SyncUnavailable);
  expect(corrupt.events.at(-1)).toBe("free");

  const failed = budgeted({ installEntries: () => Promise.reject(new Error("no space")) });
  expect(await applied(failed, await planned(failed))).toEqual(new Error("no space"));
  expect(failed.events.filter((event) => event === "free")).toHaveLength(1);
  expect(failed.events.at(-1)).toBe("free");
});

// Kills: giving the reservation back when the ended lease stops waiting, while its install still
// reads the bytes.
test("an ended lease keeps the reservation until its install has ended", async () => {
  const end = Promise.withResolvers<undefined>();
  const f = budgeted();
  f.gate.install = end.promise;
  const ended = new AbortController();
  const applying = applied(f, await planned(f), ended.signal);
  while (!f.events.includes("install")) await Bun.sleep(1);
  ended.abort();
  expect(await applying).toMatchObject({ code: "lease_invalid" });
  expect(f.events).not.toContain("free");
  end.resolve(undefined);
  await Bun.sleep(1);
  expect(f.events.at(-1)).toBe("free");
});

// Kills: giving the reservation back while a read is still under way, or reading the remaining
// digests for a lease that has ended.
test("an ended lease keeps the reservation until its read has ended and reads no more", async () => {
  const end = Promise.withResolvers<undefined>();
  const f = budgeted();
  f.gate.read = end.promise;
  const ended = new AbortController();
  const applying = applied(f, await planned(f), ended.signal);
  while (!f.events.includes("read")) await Bun.sleep(1);
  ended.abort();
  expect(await applying).toMatchObject({ code: "lease_invalid" });
  expect(f.events).toEqual(["reserve 12", "read"]);
  end.resolve(undefined);
  await Bun.sleep(1);
  expect(f.events).toEqual(["reserve 12", "read", "free"]);
});
