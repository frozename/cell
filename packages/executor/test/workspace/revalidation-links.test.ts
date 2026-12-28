import { KeyedMap } from "@cell/contract/untrusted";
import { revalidateWorkspaceTree, type RevalidationRow, WorkPacer } from "@cell/executor";
import { expect, test } from "bun:test";

const isProtected = (name: string): boolean => name === ".git" || name === "node_modules";
const directory = (path: string): RevalidationRow => ({
  path,
  type: "directory",
  mode: 0o755,
  mtimeNs: 0n,
});
const symlink = (path: string, link: string): RevalidationRow => ({
  path,
  type: "symlink",
  mtimeNs: 0n,
  link,
});

/** The path of the first link the walk refuses, or undefined when every link is accepted. */
async function refused(rows: readonly RevalidationRow[]): Promise<string | undefined> {
  const result = await revalidateWorkspaceTree(
    rows,
    [],
    [],
    isProtected,
    new WorkPacer(() => undefined),
  );
  return result.verdict === "tainted" && result.reason === "escaping-symlink"
    ? result.path
    : undefined;
}

/** Counts path text handled while `run` executes: map lookups by key length, joins by result length. */
async function pathWork(run: () => Promise<void>): Promise<number> {
  let work = 0;
  const get = Object.getOwnPropertyDescriptor(KeyedMap.prototype, "get");
  const join = Object.getOwnPropertyDescriptor(Array.prototype, "join");
  if (get === undefined || join === undefined) throw new Error("missing intrinsics");
  const lookup = get.value as (this: KeyedMap<string, unknown>, key: string) => unknown;
  const joined = join.value as (this: unknown[], separator?: string) => string;
  Reflect.defineProperty(KeyedMap.prototype, "get", {
    ...get,
    value(this: KeyedMap<string, unknown>, key: string): unknown {
      work += key.length + 1;
      return lookup.call(this, key);
    },
  });
  Reflect.defineProperty(Array.prototype, "join", {
    ...join,
    value(this: unknown[], separator?: string): string {
      const text = joined.call(this, separator);
      work += text.length + 1;
      return text;
    },
  });
  try {
    await run();
  } finally {
    Reflect.defineProperty(KeyedMap.prototype, "get", get);
    Reflect.defineProperty(Array.prototype, "join", join);
  }
  return work;
}

async function expectLinear(rows: readonly RevalidationRow[]): Promise<void> {
  const text = rows.reduce(
    (total, row) => total + row.path.length + (row.type === "symlink" ? row.link.length : 0),
    0,
  );
  let link: string | undefined;
  const work = await pathWork(async () => {
    link = await refused(rows);
  });
  expect(link).toBeUndefined();
  expect(work).toBeGreaterThan(0);
  expect(work).toBeLessThanOrEqual(12 * text);
}

// Kills: rebuilding or looking up the whole resolved path for each component of a target.
test("revalidating a target of the longest length is linear", async () => {
  const longest = Array.from({ length: 2048 }, () => "a").join("/");
  await expectLinear([symlink("other", "x"), symlink("ref", longest)]);
});

// Kills: copying a resolved prefix at each hop, or resolving a crossed link again for each link.
test("revalidating many links through one long target adds up, not multiplies", async () => {
  const target = Array.from({ length: 1000 }, () => "a").join("/");
  await expectLinear([
    // Puts every name of the target on the way to a link, so that each step looks one up.
    symlink(`${target}/leaf`, "."),
    symlink("long", target),
    ...Array.from({ length: 200 }, (_, index) =>
      symlink(`l${String(index)}`, Array.from({ length: 39 }, () => "long/..").join("/")),
    ),
  ]);
});

// Kills: moving the hop limit by one, or counting only the links a target names itself.
test("a walk may cross 40 links in all, counted through the links it crosses", async () => {
  const chain = (links: number): RevalidationRow[] =>
    Array.from({ length: links }, (_, index) =>
      symlink(`l${String(index)}`, `l${String(index + 1)}`),
    );
  expect(await refused(chain(41))).toBeUndefined();
  expect(await refused(chain(42))).toBe("l0");
  const twice = symlink("twice", "l0/../l0");
  expect(await refused([twice, ...chain(20)])).toBeUndefined();
  expect(await refused([twice, ...chain(21)])).toBe("twice");
});

// The walk before it kept a position in the tree instead of a path, for comparison only.
interface ReferenceWalk {
  readonly links: ReadonlyMap<string, string>;
  hops: number;
}

function referenceStep(
  resolved: string[],
  part: string,
  walk: ReferenceWalk,
): string[] | undefined {
  if (part === "" || part === ".") return resolved;
  if (part === "..") return resolved.pop() === undefined ? undefined : resolved;
  if (isProtected(part)) return undefined;
  resolved.push(part);
  const at = resolved.join("/");
  const next = walk.links.get(at);
  if (next === undefined) return resolved;
  walk.hops += 1;
  return walk.hops > 40 ? undefined : referenceResolve(at, next, walk);
}

function referenceResolve(path: string, link: string, walk: ReferenceWalk): string[] | undefined {
  if (link === "" || link.startsWith("/")) return undefined;
  let resolved: string[] | undefined = path.split("/").slice(0, -1);
  for (const part of link.split("/")) {
    resolved = referenceStep(resolved, part, walk);
    if (resolved === undefined) return undefined;
  }
  return resolved;
}

function referenceRefused(links: ReadonlyMap<string, string>): string | undefined {
  return [...links].find(
    ([path, link]) => referenceResolve(path, link, { links, hops: 0 }) === undefined,
  )?.[0];
}

function generator(seed: number): (below: number) => number {
  let state = seed;
  return (below) => {
    state = (Math.imul(state, 1_103_515_245) + 12_345) >>> 0;
    return Math.floor((state / 2 ** 32) * below);
  };
}

const directories = ["a", "b", "a/a", "a/b", "b/a"];
const names = ["x", "y", "z", "w"];
const common = ["a", "b", "x", "y", "z", "w", "..", "..", ".", "", "absent"];

// Kills: any change of verdict or of the reported link against the path-based walk: hop counting,
// `..` after a hop or past an absent name, loops, escapes, protected names and empty components.
test("the walk agrees with the path-based walk on generated trees", async () => {
  const pick = generator(167);
  const one = (values: readonly string[]): string => values[pick(values.length)] ?? "a";
  const differing: unknown[] = [];
  const seen = { accepted: 0, refused: 0 };
  for (let round = 0; round < 20_000; round += 1) {
    const links = new Map<string, string>();
    for (let count = 1 + pick(8); count > 0; count -= 1) {
      const parent = one(["", ...directories]);
      const parts = Array.from({ length: 1 + pick(6) }, () =>
        pick(80) === 0 ? "node_modules" : one(common),
      );
      links.set(parent === "" ? one(names) : `${parent}/${one(names)}`, parts.join("/"));
    }
    const expected = referenceRefused(links);
    const rows = [
      ...directories.map(directory),
      ...[...links].map(([path, to]) => symlink(path, to)),
    ];
    if ((await refused(rows)) !== expected) differing.push([...links]);
    seen[expected === undefined ? "accepted" : "refused"] += 1;
  }
  expect(differing).toEqual([]);
  expect(seen.accepted).toBeGreaterThan(2_000);
  expect(seen.refused).toBeGreaterThan(2_000);
});

// Kills: a hop total that differs from the path-based walk when crossed links share hops.
test("the walk agrees with the path-based walk near the hop limit", async () => {
  const pick = generator(168);
  const differing: unknown[] = [];
  const seen = { accepted: 0, refused: 0 };
  for (let round = 0; round < 2_000; round += 1) {
    const links = new Map<string, string>([["l0", "."]]);
    for (let index = 1; index < 12; index += 1) {
      const crossed = Array.from({ length: 1 + pick(3) }, () => `l${String(pick(index))}`);
      links.set(`l${String(index)}`, crossed.join("/"));
    }
    const ordered = pick(2) === 0 ? links : new Map([...links].reverse());
    const expected = referenceRefused(ordered);
    if ((await refused([...ordered].map(([path, to]) => symlink(path, to)))) !== expected)
      differing.push([...ordered]);
    seen[expected === undefined ? "accepted" : "refused"] += 1;
  }
  expect(differing).toEqual([]);
  expect(seen.accepted).toBeGreaterThan(200);
  expect(seen.refused).toBeGreaterThan(200);
});
