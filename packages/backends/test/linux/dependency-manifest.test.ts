import { expect, test } from "bun:test";
import { Buffer } from "node:buffer";

import { ManifestUsageReader } from "#linux-dependency-manifest";

interface Usage {
  readonly bytes: number;
  readonly inodes: number;
}

/** A repeatable source of integers below `limit`. */
type Draw = (limit: number) => number;

function seeded(seed: number): Draw {
  let state = seed;
  return (limit) => {
    state = (Math.imul(state, 1_103_515_245) + 12_345) >>> 0;
    return (state >>> 8) % limit;
  };
}

/** What parsing the whole manifest at once gives; undefined for one that is not a manifest. */
function parsedUsage(manifest: string): Usage | undefined {
  let entries: unknown;
  try {
    entries = JSON.parse(manifest);
  } catch {
    return undefined;
  }
  if (!Array.isArray(entries)) return undefined;
  let bytes = Buffer.byteLength(manifest);
  for (const entry of entries as unknown[]) {
    if (!Array.isArray(entry)) return undefined;
    const [, type, , size] = entry as unknown[];
    if (typeof type !== "string" || typeof size !== "number") return undefined;
    if (!Number.isSafeInteger(size) || size < 0) return undefined;
    if (type === "f") bytes += size;
  }
  return { bytes, inodes: entries.length };
}

/** Reads the manifest in pieces of 1 to `longest` bytes. */
function readUsage(manifest: string, draw: Draw, longest: number): Usage | undefined {
  const bytes = Buffer.from(manifest);
  const reader = new ManifestUsageReader();
  try {
    for (let offset = 0; offset < bytes.byteLength;) {
      const end = offset + 1 + draw(longest);
      reader.add(bytes.subarray(offset, end));
      offset = end;
    }
    return reader.usage();
  } catch {
    return undefined;
  }
}

const fragments = [
  '],["',
  "],[",
  "]]\n",
  '[["',
  "[",
  "]",
  "{",
  "}",
  ",",
  '"',
  "\\",
  '\\"',
  "\n",
  "\u0001",
  "a",
  "é",
  "\u{1f600}",
  "\ud800",
  " ",
];

function name(draw: Draw): string {
  return Array.from({ length: draw(6) }, () => fragments[draw(fragments.length)] ?? "").join("");
}

function entries(draw: Draw): unknown[] {
  return Array.from({ length: draw(6) }, () => [
    name(draw),
    ["d", "f", "l"][draw(3)],
    draw(512),
    draw(100_000),
    name(draw),
  ]);
}

// Kills: ending an entry at a quote, bracket or comma inside a path or a link target.
test.each([
  ["a path", ["a],[", "f", 0o444, 5, "digest"]],
  ["a path with quotes", ['a"],["', "f", 0o444, 5, "digest"]],
  ["a path with a backslash", ["a\\", "f", 0o444, 5, "digest"]],
  ["a link target", ["link", "l", 0o777, 5, "xx],["]],
])("%s that ends like an entry is counted once", (_, entry) => {
  const manifest = `${JSON.stringify([entry, ["next", "f", 0o444, 7, "digest"]])}\n`;
  const sizes = entry[1] === "f" ? 12 : 7;
  expect(readUsage(manifest, seeded(1), 8)).toEqual({
    bytes: Buffer.byteLength(manifest) + sizes,
    inodes: 2,
  });
});

// Kills: refusing or miscounting any manifest JSON.parse accepts, however it is spaced or split between reads.
test("the reader agrees with JSON.parse on random manifests", () => {
  const draw = seeded(20_260);
  for (let round = 0; round < 5000; round += 1) {
    const manifest = `${JSON.stringify(entries(draw), null, draw(3))}${"\n".repeat(draw(3))}`;
    const expected = parsedUsage(manifest);
    expect(expected).toBeDefined();
    const actual = readUsage(manifest, draw, draw(2) === 0 ? 4 : 4096);
    expect({ manifest, usage: actual }).toEqual({ manifest, usage: expected });
  }
});

// Kills: accepting text JSON.parse refuses, such as a cut, unbalanced or trailing part, or an entry that is not one.
test("the reader agrees with JSON.parse on damaged manifests", () => {
  const draw = seeded(7);
  const pieces = ["", ",", "[", "]", "{", "}", '"', "\\", " ", " ", "1", "-", "[]", "[1]", "null"];
  let refused = 0;
  for (let round = 0; round < 10_000; round += 1) {
    const manifest = JSON.stringify(entries(draw), null, draw(3));
    const at = draw(manifest.length + 1);
    const piece = pieces[draw(pieces.length)] ?? "";
    // A cut inside a surrogate pair would not survive the encoding to bytes.
    const damaged = Buffer.from(
      manifest.slice(0, at) + piece + manifest.slice(at + draw(3)),
    ).toString();
    const expected = parsedUsage(damaged);
    if (expected === undefined) refused += 1;
    const actual = readUsage(damaged, draw, 64);
    expect({ damaged, usage: actual }).toEqual({ damaged, usage: expected });
  }
  expect(refused).toBeGreaterThan(1000);
  expect(refused).toBeLessThan(9000);
});
