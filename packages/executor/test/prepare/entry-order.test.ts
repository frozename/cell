import { KeyedMap } from "@cell/contract/untrusted";
import { expect, test } from "bun:test";

import { isJsonObject, objectEntries } from "#prepare-types";

const edges = [
  "b",
  "10",
  "9",
  "",
  "0",
  "00",
  "01",
  "-1",
  "-0",
  "1.5",
  "1e3",
  " 2",
  "2 ",
  "2",
  "4294967294",
  "4294967295",
  "4294967296",
  "42949672950",
  "9007199254740993",
  "٣",
  "__proto__",
  "constructor",
  "a",
];

function shuffled(names: readonly string[], seed: number): string[] {
  let state = seed;
  return names
    .map((name) => {
      state = (Math.imul(state, 1_103_515_245) + 12_345) >>> 0;
      return { name, at: state >>> 8 };
    })
    .sort((left, right) => left.at - right.at)
    .map(({ name }) => name);
}

// Kills: any other order than that of an ordinary object: integer-like names first and ascending,
// up to the largest index of an array, then all others as they were added.
test("entries are listed in the order of an ordinary object", () => {
  for (let seed = 1; seed <= 200; seed += 1) {
    const random = Array.from({ length: 30 }, (_, at) => String((seed * 7919 * (at + 1)) % 99_991));
    const names = shuffled([...new Set([...edges, ...random])], seed);
    const entries = names.map((name, index): [string, unknown] => [name, index]);
    expect(objectEntries(new KeyedMap(entries))).toEqual(
      Object.entries(Object.fromEntries(entries)),
    );
  }
});

// Kills: taking an array, an ordinary object or a built-in map for a parsed JSON object.
test("only a keyed map is a parsed JSON object", () => {
  expect(isJsonObject(new KeyedMap())).toBe(true);
  for (const value of [new Map(), {}, [], null, "{}"]) expect(isJsonObject(value)).toBe(false);
});
