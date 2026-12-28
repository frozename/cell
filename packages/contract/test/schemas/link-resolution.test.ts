import * as contract from "@cell/contract";
import { KeyedMap } from "@cell/contract/untrusted";
import { expect, test } from "bun:test";

const metadata = { size: 0 as const, mtime: 0, mode: 0 };
const directory = (path: string): contract.ManifestEntry => ({
  ...metadata,
  path,
  type: "directory",
});
const symlink = (path: string, link: string): contract.ManifestEntry => ({
  ...metadata,
  path,
  type: "symlink",
  link,
});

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

function textOf(entries: readonly contract.ManifestEntry[]): number {
  return entries.reduce(
    (total, entry) =>
      total + entry.path.length + (entry.type === "symlink" ? entry.link.length : 0),
    0,
  );
}

const inspected = async (entries: unknown): Promise<boolean> =>
  (await contract.parseWorkspaceInspectionPaced(entries, () => undefined)) !== undefined;

const parsers = [
  ["inspection", inspected],
  [
    "manifest",
    (manifest: unknown): Promise<boolean> =>
      Promise.resolve(contract.SyncPlanRequestSchema.shape.args.safeParse({ manifest }).success),
  ],
] as const;

async function expectLinear(
  accepts: (entries: unknown) => Promise<boolean>,
  entries: readonly contract.ManifestEntry[],
): Promise<void> {
  let accepted = false;
  const work = await pathWork(async () => {
    accepted = await accepts(entries);
  });
  expect(accepted).toBe(true);
  expect(work).toBeGreaterThan(0);
  expect(work).toBeLessThanOrEqual(8 * textOf(entries));
}

const longest = Array.from({ length: 2048 }, () => "a").join("/");

// Kills: rebuilding or looking up the whole resolved path for each component of a target.
test.each(parsers)(
  "resolving a target of the longest length is linear: %s",
  async (_label, accepts) => {
    await expectLinear(accepts, [symlink("ref", longest)]);
    await expectLinear(accepts, [symlink("other", "x"), symlink("ref", longest)]);
  },
);

// Kills: copying a resolved prefix at each hop, so that hops multiply by the prefix length.
test.each(parsers)(
  "hops through a long prefix add up, not multiply: %s",
  async (_label, accepts) => {
    const parts = Array.from({ length: 1000 }, () => "d");
    const prefix = parts.join("/");
    const hops = Array.from({ length: 800 }, () => "here").join("/");
    await expectLinear(accepts, [
      ...parts.map((_, index) => directory(parts.slice(0, index + 1).join("/"))),
      symlink(`${prefix}/here`, "."),
      ...Array.from({ length: 40 }, (_, index) => symlink(`${prefix}/l${String(index)}`, hops)),
    ]);
  },
);

// Kills: resolving a link again each time another link crosses it.
test.each(parsers)(
  "a link crossed by many others is resolved once: %s",
  async (_label, accepts) => {
    const links = Array.from({ length: 18 }, (_, index) =>
      symlink(`l${String(index + 1)}`, `l${String(index)}/l${String(index)}`),
    );
    await expectLinear(accepts, [...links.reverse(), symlink("l0", ".")]);
  },
);

// The resolver before it kept a position in the tree instead of a path, for comparison only.
function referenceStep(resolved: string[], component: string): boolean {
  const folded = component.toLowerCase();
  if (component === "" || component.includes("\\") || component.includes("\0")) return false;
  if (folded === ".git" || folded === "node_modules") return false;
  if (component === "..") return resolved.pop() !== undefined;
  if (component !== ".") resolved.push(component);
  return true;
}

function referenceResolve(
  path: string,
  target: string,
  links: ReadonlyMap<string, string>,
  active: ReadonlySet<string>,
): string[] | undefined {
  let resolved = path.split("/").slice(0, -1);
  for (const component of target.split("/")) {
    if (!referenceStep(resolved, component)) return undefined;
    if (component === "." || component === "..") continue;
    const at = resolved.join("/");
    const next = links.get(at);
    if (next === undefined) continue;
    if (active.has(at)) return undefined;
    const crossed = referenceResolve(at, next, links, new Set([...active, at]));
    if (crossed === undefined) return undefined;
    resolved = crossed;
  }
  return resolved;
}

function referenceConfined(links: ReadonlyMap<string, string>): boolean {
  return [...links].every(
    ([path, target]) => referenceResolve(path, target, links, new Set([path])) !== undefined,
  );
}

function generator(seed: number): (below: number) => number {
  let state = seed;
  return (below) => {
    state = (Math.imul(state, 1_103_515_245) + 12_345) >>> 0;
    return Math.floor((state / 2 ** 32) * below);
  };
}

const directories = ["a", "b", "a/a", "a/b", "b/a", "a/a/b"];
const names = ["x", "y", "z"];
const common = ["a", "b", "x", "y", "z", "..", "..", ".", "absent", "é"];
const rare = ["", ".git", "NODE_MODULES", "back\\slash", "nul\0"];

function generatedLinks(pick: (below: number) => number): Map<string, string> {
  const one = (values: readonly string[]): string => values[pick(values.length)] ?? "a";
  return new Map(
    Array.from({ length: 1 + pick(6) }, () => {
      const parent = one(["", ...directories]);
      const target = Array.from({ length: 1 + pick(7) }, () =>
        one(pick(60) === 0 ? rare : common),
      ).join("/");
      return [parent === "" ? one(names) : `${parent}/${one(names)}`, target];
    }),
  );
}

// Kills: any change of verdict against the path-based resolver: order of hops, `..` after a hop or
// past an absent name, cycles, escapes, protected names and links whose target is absent.
test("resolution agrees with the path-based resolver on generated trees", async () => {
  const pick = generator(166);
  const differing: unknown[] = [];
  const seen = { confined: 0, refused: 0, alone: 0 };
  for (let round = 0; round < 20_000; round += 1) {
    const links = generatedLinks(pick);
    const entries = [...links].map(([path, link]) => symlink(path, link));
    const confined = referenceConfined(links);
    const accepted = await inspected([...directories.map(directory), ...entries]);
    if (accepted !== confined) differing.push([...links]);
    for (const entry of entries) {
      const alone = referenceResolve(entry.path, links.get(entry.path) ?? "", new Map(), new Set());
      if (contract.ManifestEntrySchema.safeParse(entry).success !== (alone !== undefined))
        differing.push(entry);
      seen.alone += 1;
    }
    seen[confined ? "confined" : "refused"] += 1;
  }
  expect(differing).toEqual([]);
  expect(seen.confined).toBeGreaterThan(2_000);
  expect(seen.refused).toBeGreaterThan(2_000);
  expect(seen.alone).toBeGreaterThan(20_000);
});
