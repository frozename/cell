import { WorkPacer } from "@cell/executor";
import { expect, test } from "bun:test";

import { DEFAULT_GIT_IMPORT_LIMITS } from "#linux-git-bundle";
import { GitBundleImporter } from "#linux-git-import";
import {
  type GitObject,
  type GitTreeRow,
  importedEntries,
  parseObjectBatch,
  treeRows,
} from "#linux-git-tree";

import { bytes, concat, crafted, fakePodman, FixtureRepo, withScratch } from "./git-fixture.js";

const MIB = 1024 * 1024;
const image = `localhost/cell-linux-sandbox@sha256:${"e".repeat(64)}`;

function tree(contents: readonly Uint8Array[], paths: number): Parameters<typeof importedEntries> {
  const objects = new Map<string, GitObject>();
  for (const [index, data] of contents.entries())
    objects.set(index.toString(16).padStart(40, "0"), { type: "blob", data });
  const oids = [...objects.keys()];
  const rows = Array.from({ length: paths }, (_, index): GitTreeRow => {
    const oid = oids[index % oids.length] ?? "";
    const size = objects.get(oid)?.data.byteLength ?? 0;
    return { path: `f${String(index)}`, kind: "file", oid, size };
  });
  return [rows, objects, new WorkPacer(() => undefined)];
}

/** The event loop turns other work gets while `work` runs. */
async function turnsDuring(work: () => Promise<unknown>): Promise<number> {
  let turns = 0;
  let running = true;
  const next = (): void => {
    if (!running) return;
    turns += 1;
    setImmediate(next);
  };
  setImmediate(next);
  await work();
  running = false;
  return turns;
}

// Kills: scanning an imported tree's content in one synchronous pass, whether its bytes are in
// one blob, in several distinct blobs or spread over many small rows.
test.each([
  ["one large blob", [new Uint8Array(8 * MIB).fill(45)], 1],
  ["distinct blobs", [45, 46, 47, 48].map((byte) => new Uint8Array(2 * MIB).fill(byte)), 4],
  ["many small rows", [Uint8Array.of(1)], 4096],
])("importing %s lets other work run throughout", async (_name, contents, paths) => {
  const args = tree(contents, paths);
  expect(await turnsDuring(() => importedEntries(...args))).toBeGreaterThanOrEqual(14);
});

const objectId = (index: number): string => index.toString(16).padStart(40, "0");

/** A commit over `depth` nested directories whose innermost one holds `count` files. */
function deepTree(depth: number, count: number): Map<string, GitObject> {
  const entry = (mode: string, name: string, index: number): Uint8Array =>
    concat(bytes(`${mode} ${name}\0`), Buffer.from(objectId(index), "hex"));
  const files = Array.from({ length: count }, (_, index) =>
    entry("100644", `f${String(index)}`, 1),
  );
  const objects = new Map<string, GitObject>([
    [objectId(0), { type: "commit", data: bytes(`tree ${objectId(depth + 2)}\n\n`) }],
    [objectId(1), { type: "blob", data: Uint8Array.of(1) }],
    [objectId(2), { type: "tree", data: concat(...files) }],
  ]);
  for (let index = 3; index <= depth + 2; index += 1)
    objects.set(objectId(index), { type: "tree", data: entry("40000", "d", index - 1) });
  return objects;
}

const walkTree = (check: () => void): ReturnType<typeof treeRows> => {
  const pacer = new WorkPacer(check);
  return treeRows(deepTree(1000, 3096), objectId(0), "sha1", DEFAULT_GIT_IMPORT_LIMITS, pacer);
};

// Kills: walking a tree in one synchronous pass, or yielding only between its directories.
test("walking a deep tree of many entries lets other work run throughout", async () => {
  expect(await turnsDuring(() => walkTree(() => undefined))).toBeGreaterThanOrEqual(14);
});

// Kills: a walk that goes on after its caller has gone, or returns the rows it had.
test("a walk ends at the yield where its caller has gone", async () => {
  let checks = 0;
  const gone = new Error("gone");
  const walk = walkTree(() => {
    checks += 1;
    if (checks === 3) throw gone;
  });
  expect(await walk.catch((error: unknown) => error)).toBe(gone);
  expect(checks).toBe(3);
});

// Kills: parsing every object of an import in one synchronous pass.
test("parsing many objects lets other work run throughout", async () => {
  const batch = concat(
    ...Array.from({ length: 4096 }, (_, index) => bytes(`${objectId(index)} blob 1\na\n`)),
  );
  const parse = (): Promise<unknown> =>
    parseObjectBatch(batch, "sha1", new WorkPacer(() => undefined));
  expect(await turnsDuring(parse)).toBeGreaterThanOrEqual(14);
});

/** `count` links to one target. */
function linkRows(count: number, target: string): Parameters<typeof importedEntries> {
  const link = bytes(target);
  const objects = new Map<string, GitObject>([[objectId(1), { type: "blob", data: link }]]);
  const rows = Array.from({ length: count }, (_, index): GitTreeRow => ({
    path: `l${String(index)}`,
    kind: "symlink",
    oid: objectId(1),
    size: link.byteLength,
  }));
  return [rows, objects, new WorkPacer(() => undefined)];
}

// Kills: resolving every link of a tree in one synchronous pass.
test("resolving many links lets other work run throughout", async () => {
  const args = linkRows(1000, "x/".repeat(100) + "x");
  // The rows alone take 4 yields.
  expect(await turnsDuring(() => importedEntries(...args))).toBeGreaterThanOrEqual(12);
});

// Kills: pacing link resolution by the paths it reaches but not by the names it folds.
test("folding long link components lets other work run throughout", async () => {
  const args = linkRows(400, Array.from({ length: 15 }, () => "n".repeat(255)).join("/"));
  // The rows and the paths alone take 14 yields.
  expect(await turnsDuring(() => importedEntries(...args))).toBeGreaterThanOrEqual(20);
});

// Kills: scanning a blob again for every path that holds it.
test("a blob at many paths is scanned once", async () => {
  const [rows, objects] = tree([new Uint8Array(MIB)], 64);
  let examined = 0;
  const pacer = new WorkPacer(() => undefined);
  const spend = pacer.spend;
  Object.defineProperty(pacer, "spend", {
    value: (bytes: number) => {
      examined += bytes;
      return spend(bytes);
    },
  });
  const entries = await importedEntries(rows, objects, pacer);
  expect(entries.map(({ path }) => path)).toEqual(rows.map(({ path }) => path));
  // One pass for the bounded rules and one for the private-key rule.
  expect(examined).toBe(2 * MIB);
});

/** A signal that reads as aborted from the `at`th time anything asks it, and counts the asks. */
function abortsAt(at: number): { readonly signal: AbortSignal; readonly asked: () => number } {
  let asked = 0;
  const { signal } = new AbortController();
  Object.defineProperty(signal, "aborted", {
    get: () => {
      asked += 1;
      return asked >= at;
    },
  });
  return { signal, asked: () => asked };
}

// Kills: an import that finishes its scan, or returns the entries it had, after its caller
// aborted it at a yield or just as the last entry was done.
test("an import aborted while its tree is scanned is unavailable", async () => {
  await withScratch("cell-git-yield-", async (root) => {
    const repo = await FixtureRepo.create(root, "sha1");
    const oid = await repo.blob(new Uint8Array(4 * MIB).fill(45));
    const head = await repo.commit(await repo.tree([{ mode: "100644", name: "a", oid }]));
    const body = crafted("sha1", head, await repo.pack(head));
    const podman = await fakePodman(root);
    const importer = new GitBundleImporter({ podman: [podman.path], podmanEnv: {}, image });
    const whole = abortsAt(Number.POSITIVE_INFINITY);
    expect(await importer.import(head, body, whole.signal)).toMatchObject({ ok: true, head });
    const asks = whole.asked();
    // The scan of the blob asks at every yield, and the import asks once more at its end.
    expect(asks).toBeGreaterThanOrEqual(8);
    for (const at of [asks - 4, asks]) {
      const stopped = abortsAt(at);
      expect(await importer.import(head, body, stopped.signal)).toEqual({
        ok: false,
        reason: "unavailable",
      });
      expect(stopped.asked()).toBe(at);
    }
  });
}, 30_000);
