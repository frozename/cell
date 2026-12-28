import type { ArchiveEntry, SuppliedContent } from "@cell/executor";

import { SyncLeaseInvalid, SyncReject, WorkPacer } from "@cell/executor";
import { expect, test } from "bun:test";

import { workspaceApplier } from "#linux-workspace-applier";
import {
  batchHeader,
  maxBatchEntries,
  type WorkspaceUpload,
  workspaceUpload,
} from "#linux-workspace-protocol";

import { failure } from "./harness.js";

const pacer = (check: () => void = () => undefined): WorkPacer => new WorkPacer(check);
const remaining = (): { entries: number; bytes: number } => ({ entries: 200_000, bytes: 1 << 20 });

function entry(path: string, fields: Partial<ArchiveEntry> = {}): ArchiveEntry {
  const data = new Uint8Array();
  return { path, type: "file", size: 0, mtime: "1.5", mode: 0o644, data, sparse: false, ...fields };
}

/** Counts the event loop turns other work gets during `work`; `turn` sees each count. */
async function turnsDuring<T>(
  work: Promise<T>,
  turn: (count: number) => void = () => undefined,
): Promise<{ result: T; turns: number }> {
  let turns = 0;
  let running = true;
  const next = (): void => {
    if (!running) return;
    turns += 1;
    turn(turns);
    setImmediate(next);
  };
  setImmediate(next);
  const result = await work;
  running = false;
  return { result, turns };
}

/** The header as one JSON text of the whole batch. */
function wholeHeader({ remove, install, bytes }: WorkspaceUpload, managedViews: string[]): string {
  return JSON.stringify({
    remove,
    install: install.map((item) => item.entry),
    bytes,
    managedViews,
  });
}

const text = (bytes: Uint8Array): string => new TextDecoder().decode(bytes);

// Kills: a header that differs in any byte from the JSON text of the whole batch: its separators,
// empty lists, escapes, member order or the characters at the edge of a piece.
test("a batch header has the bytes of its JSON text", async () => {
  const sha256 = "a".repeat(64);
  const names = ['a "quoted"', "b\u2028line", "é", "\u{1F600}", "z\ttab"];
  const entries = names.flatMap((name) => [
    entry(name, { type: "directory", mode: 0o755 }),
    entry(`${name}/file`, { data: new Uint8Array(3), size: 3 }),
    entry(`${name}/link`, { type: "symlink", link: "file" }),
  ]);
  const sources = new Map([["é/file", { file: '/store/"é"', sha256 }]]);
  const supplied: SuppliedContent = { sources, placed: () => undefined };
  const removed = ["old", "old/é"];
  const batches = [
    await workspaceUpload([], [], remaining, pacer()),
    await workspaceUpload(removed, [], remaining, pacer()),
    await workspaceUpload(removed, entries, remaining, pacer(), supplied),
  ];
  for (const batch of batches)
    for (const views of [[], ["one/node_modules", "two/node_modules"]])
      expect(text(await batchHeader(batch, views, pacer()))).toBe(wholeHeader(batch, views));
  expect(batches.some((batch) => wholeHeader(batch, []).includes('"source"'))).toBe(true);
  // Long enough for several pieces, at each offset of a character of four bytes.
  for (const shift of ["", "x", "xx", "xxx"]) {
    const wide = Array.from(
      { length: 2000 },
      (_, n) => `${shift}${"\u{1F600}".repeat(30)}${String(n)}`,
    );
    const batch = await workspaceUpload(wide, [], remaining, pacer());
    expect(text(await batchHeader(batch, [], pacer()))).toBe(wholeHeader(batch, []));
  }
});

const full = Array.from({ length: maxBatchEntries }, (_, n) =>
  entry(`é/${String(n).padStart(6, "0")}`),
);

// Kills: checking a full batch, or encoding its header, in one step; or going on with either once
// the lease has ended.
test("a full batch is checked and encoded in turns", async () => {
  const paths = full.map(({ path }) => `old-${path}`);
  const upload = await turnsDuring(workspaceUpload(paths, full, remaining, pacer()));
  expect(upload.turns).toBeGreaterThan(800);
  const header = await turnsDuring(batchHeader(upload.result, [], pacer()));
  expect(header.turns).toBeGreaterThan(500);
  expect(text(header.result)).toBe(wholeHeader(upload.result, []));
  const ended = new Error("ended");
  const stop = (): WorkPacer =>
    pacer(() => {
      throw ended;
    });
  for (const work of [
    (): Promise<unknown> => workspaceUpload([], full, remaining, stop()),
    (): Promise<unknown> => batchHeader(upload.result, [], stop()),
  ]) {
    const stopped = await turnsDuring(failure(work()));
    expect(stopped.result).toBe(ended);
    expect(stopped.turns).toBeLessThan(4);
  }
});

// Kills: starting a batch whose lease ended while its upload was checked.
test("a lease that ends during the upload checks starts no batch", async () => {
  const lease = new AbortController();
  let applied = 0;
  const applier = workspaceApplier(() => {
    applied += 1;
    return Promise.resolve();
  }, remaining);
  const installing = failure(applier.installEntries(full, lease.signal));
  const { result, turns } = await turnsDuring(installing, (turn) => {
    if (turn === 3) lease.abort();
  });
  expect(result).toBeInstanceOf(SyncLeaseInvalid);
  expect(turns).toBeLessThan(6);
  expect(applied).toBe(0);
});

// Kills: accepting a path twice or outside the workspace, or refusing paths for their order.
test("a batch's paths may come in any order but must be distinct and confined", async () => {
  const names = ["b", "a", "a/é", "a/z"];
  const batch = await workspaceUpload(
    names,
    names.map((path) => entry(path)),
    remaining,
    pacer(),
  );
  expect(batch.remove).toEqual(names);
  expect(batch.install.map((item) => item.entry.path)).toEqual(names);
  for (const paths of [["a", "b", "a"], ["../a"], ["a/.git/x"]]) {
    const removing = workspaceUpload(paths, [], remaining, pacer());
    expect(await failure(removing)).toBeInstanceOf(SyncReject);
    const installing = workspaceUpload(
      [],
      paths.map((path) => entry(path)),
      remaining,
      pacer(),
    );
    expect(await failure(installing)).toBeInstanceOf(SyncReject);
  }
});
