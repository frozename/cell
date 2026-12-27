import type { ManifestEntry } from "@cell/contract";

import {
  calculatePlan,
  checkedInspection,
  deriveInputTreeDigest,
  type InspectedEntry,
  parseManifest,
  parsePlanResponse,
  revalidateWorkspaceTree,
  WorkPacer,
} from "@cell/executor";
import { expect, spyOn, test } from "bun:test";

import { classifyInspection } from "#workspace-inspection";
import { inByteOrder } from "#workspace-path-order";

import { turnsDuring } from "./turns.js";

const largest = 100_000;
const pacer = (check: () => void = () => undefined): WorkPacer => new WorkPacer(check);

/** The largest manifest: directories, files and links, with some below others. */
function tree(count = largest): ManifestEntry[] {
  return Array.from({ length: count }, (_, index): ManifestEntry => {
    const name = `e${String(index * 7919)}`;
    if (index % 4 === 0)
      return { path: `d${String(index)}`, type: "directory", size: 0, mtime: 1, mode: 0o755 };
    const path = `d${String(index - (index % 4))}/${name}`;
    if (index % 4 === 1) return { path, type: "symlink", size: 0, mtime: 1, mode: 0, link: "." };
    return { path, type: "file", size: 1, mtime: 1, mode: 0o644, sha256: "a".repeat(64) };
  });
}

function rowsOf(entries: readonly ManifestEntry[]): InspectedEntry[] {
  return entries.map((entry): InspectedEntry => {
    const { path } = entry;
    const mtimeNs = BigInt(entry.mtime) * 1_000_000n;
    if (entry.type === "symlink") return { path, type: entry.type, mtimeNs, link: entry.link };
    const { mode } = entry;
    if (entry.type === "directory") return { path, type: entry.type, mtimeNs, mode };
    return { path, type: entry.type, mtimeNs, mode, size: entry.size, sha256: entry.sha256 };
  });
}

/**
 * Runs `work` and returns the most path lookups, comparisons and encodings done between two turns
 * of the event loop, so that the interval is measured without a clock.
 */
async function largestStep(work: () => Promise<unknown>): Promise<number> {
  let step = 0;
  let most = 0;
  const targets: readonly (readonly [object, string])[] = [
    [Map.prototype, "get"],
    [Map.prototype, "set"],
    [Set.prototype, "has"],
    [Set.prototype, "add"],
    [Buffer, "compare"],
    [Buffer, "from"],
    [TextEncoder.prototype, "encode"],
  ];
  const originals = targets.map(([target, name]) => {
    const descriptor = Object.getOwnPropertyDescriptor(target, name);
    if (descriptor === undefined) throw new Error(`missing ${name}`);
    const original = descriptor.value as (...args: unknown[]) => unknown;
    Object.defineProperty(target, name, {
      ...descriptor,
      value(this: unknown, ...args: unknown[]): unknown {
        step += 1;
        return Reflect.apply(original, this, args);
      },
    });
    return { target, name, descriptor };
  });
  try {
    await turnsDuring(work, () => {
      most = Math.max(most, step);
      step = 0;
    });
  } finally {
    for (const { target, name, descriptor } of originals)
      Object.defineProperty(target, name, descriptor);
  }
  return Math.max(most, step);
}

const works: readonly [string, () => (check?: () => void) => Promise<unknown>][] = [
  [
    "validating a manifest",
    (): ((check?: () => void) => Promise<unknown>) => {
      const manifest = tree();
      return (check) => parseManifest(manifest, pacer(check));
    },
  ],
  [
    "validating a manifest of links",
    (): ((check?: () => void) => Promise<unknown>) => {
      const manifest = Array.from({ length: largest }, (_, index): ManifestEntry => {
        const path = `l${String(index)}`;
        return { path, type: "symlink", size: 0, mtime: 0, mode: 0, link: "x" };
      });
      return (check) => parseManifest(manifest, pacer(check));
    },
  ],
  [
    "calculating a plan",
    (): ((check?: () => void) => Promise<unknown>) => {
      const desired = tree();
      const current = desired.map((entry, index) =>
        index % 2 === 0 ? entry : { ...entry, path: `${entry.path}x` },
      );
      return (check) => calculatePlan(current, desired, "plan", pacer(check));
    },
  ],
  [
    "classifying an inspection",
    (): ((check?: () => void) => Promise<unknown>) => {
      const rows = checkedInspection(rowsOf(tree()));
      return (check) => classifyInspection(rows, pacer(check));
    },
  ],
  [
    "classifying an inspection of directories",
    (): ((check?: () => void) => Promise<unknown>) => {
      const rows = Array.from({ length: largest }, (_, index): InspectedEntry => {
        return { path: `d${String(index)}`, type: "directory", mtimeNs: 0n, mode: 0o755 };
      });
      return (check) => classifyInspection(checkedInspection(rows), pacer(check));
    },
  ],
  [
    "classifying an inspection without a usable link",
    (): ((check?: () => void) => Promise<unknown>) => {
      const rows = rowsOf(tree());
      rows.push({ path: "out", type: "symlink", mtimeNs: 0n, link: ".." });
      return (check) => classifyInspection(rows, pacer(check));
    },
  ],
  [
    "revalidating a retained tree",
    (): ((check?: () => void) => Promise<unknown>) => {
      const manifest = tree();
      const rows = checkedInspection(rowsOf(manifest));
      return (check) => revalidateWorkspaceTree(rows, manifest, [], () => false, pacer(check));
    },
  ],
  [
    "digesting an input tree",
    (): ((check?: () => void) => Promise<unknown>) => {
      const rows = checkedInspection(rowsOf(tree()));
      return (check) => deriveInputTreeDigest(rows, pacer(check));
    },
  ],
  [
    "validating a reply",
    (): ((check?: () => void) => Promise<unknown>) => {
      const need = Array.from({ length: largest }, (_, index) => `f${String(index + largest)}`);
      return (check) => parsePlanResponse({ planId: "plan", need, remove: [] }, pacer(check));
    },
  ],
];

// Kills: any phase over the largest manifest or inspection that runs without a yield: building or
// reading a lookup, sorting, merging, walking links or checking the order of a reply.
test.each(works)("%s of the largest size yields at a bounded interval", async (_label, prepare) => {
  const work = prepare();
  const { outcome, turns } = await turnsDuring(work);
  expect(outcome).not.toBeInstanceOf(Error);
  expect(outcome).toBeDefined();
  expect(turns).toBeGreaterThan(64);
  // A phase that looked at every entry without a yield would do at least as many as there are.
  const again = prepare();
  expect(await largestStep(again)).toBeLessThan(largest / 2);
});

// Kills: going on after the check a yield ends with has thrown.
test.each(works)("%s ends at the yield whose check throws", async (_label, prepare) => {
  const work = prepare();
  const ended = new Error("ended");
  let checks = 0;
  const { outcome, turns } = await turnsDuring(() =>
    work(() => {
      checks += 1;
      if (checks === 3) throw ended;
    }),
  );
  expect(outcome).toBe(ended);
  expect(checks).toBe(3);
  expect(turns).toBeLessThan(8);
});

function generator(seed: number): (limit: number) => number {
  let state = seed;
  return (limit) => {
    state = (Math.imul(state, 1_103_515_245) + 12_345) >>> 0;
    return (state >>> 8) % limit;
  };
}

const byteSorted = (paths: readonly string[]): string[] =>
  paths.toSorted((left, right) => Buffer.compare(Buffer.from(left), Buffer.from(right)));

// Kills: UTF-16 order, losing or repeating a path where sorted runs end or are merged, or encoding
// a path again for a comparison.
test.each([0, 1, 255, 256, 257, 511, 768, 1281, 5000])(
  "%d paths are put in the order of their bytes and encoded once each",
  async (count) => {
    const pick = generator(count + 1);
    const names = ["a", "B", "z", "-", "é", "～", "\u{1F600}", "\u{10000}", "~"];
    const name = (): string => names[pick(names.length)] ?? "a";
    const paths = Array.from(
      { length: count },
      (_, index) => `${name()}${name()}/${name()}${String(index)}`,
    );
    const expected = byteSorted(paths);
    const encoded = spyOn(Buffer, "from");
    try {
      expect(await inByteOrder(paths, pacer())).toEqual(expected);
      expect(encoded).toHaveBeenCalledTimes(count);
    } finally {
      encoded.mockRestore();
    }
  },
);

function different(left: ManifestEntry | undefined, right: ManifestEntry): boolean {
  return left === undefined || !Bun.deepEquals(left, right);
}

// Kills: any change of what is planned, or of its order, against sorting and comparing in one step.
test("a plan holds what a calculation in one step holds, in the same order", async () => {
  const pick = generator(7);
  for (let round = 0; round < 40; round += 1) {
    const all = tree(1 + pick(900));
    const keep = (entry: ManifestEntry): ManifestEntry[] => {
      const change = pick(5);
      if (change === 0) return [];
      return [change === 1 ? { ...entry, mtime: 2 } : entry];
    };
    const current = all.flatMap(keep);
    const desired = all.flatMap(keep);
    const stale = Array.from({ length: pick(300) }, () => `s\u{1F600}${String(pick(1000))}`);
    const old = new Map(current.map((entry) => [entry.path, entry]));
    const next = new Map(desired.map((entry) => [entry.path, entry]));
    const removed = current.filter(({ path, type }) => next.get(path)?.type !== type);
    expect(await calculatePlan(current, desired, "plan", pacer(), stale)).toEqual({
      planId: "plan",
      need: byteSorted(
        desired.filter((entry) => different(old.get(entry.path), entry)).map(({ path }) => path),
      ),
      remove: byteSorted([...new Set([...removed.map(({ path }) => path), ...stale])]),
    });
  }
});

// Kills: validating a value again after a layer of the same request has validated it, or taking a
// copy or another object with the same shape for one that has been validated.
test("a validated value is not validated again and nothing else passes for one", async () => {
  const counted = async (work: () => Promise<unknown>): Promise<[unknown, number]> => {
    const { outcome, turns } = await turnsDuring(work);
    return [outcome, turns];
  };
  const [manifest, turns] = await counted(() => parseManifest(tree(5000), pacer()));
  expect(turns).toBeGreaterThan(5);
  const [same, none] = await counted(() => parseManifest(manifest, pacer()));
  expect(same).toBe(manifest);
  expect(none).toBeLessThan(2);
  const [plan] = await counted(() => calculatePlan([], manifest as ManifestEntry[], "p", pacer()));
  expect(await parsePlanResponse(plan, pacer())).toBe(plan as never);
  const copy = structuredClone(manifest) as Record<string, unknown>[];
  copy.push({ path: "../out", type: "directory", size: 0, mtime: 0, mode: 0o755 });
  expect(await parseManifest(copy, pacer())).toBeUndefined();
  const reply = structuredClone(plan) as { need: string[] };
  reply.need.reverse();
  expect(await parsePlanResponse(reply, pacer())).toBeUndefined();
});
