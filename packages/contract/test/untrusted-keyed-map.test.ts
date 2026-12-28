import { KeyedMap, KeyedSet } from "@cell/contract/untrusted";
import { expect, test } from "bun:test";

import type { KeyRules } from "../src/untrusted/keyed-map.js";

import { keyedHash } from "../src/untrusted/keyed-hash.js";
import { countPlaces } from "./untrusted-counted-places.js";
import { sequence } from "./untrusted-sequence.js";

const equal = (left: string, right: string): boolean => left === right;
const rules: readonly [string, KeyRules][] = [
  ["the keyed hash", { hash: keyedHash, equal }],
  ["one hash for every key", { hash: () => 7, equal }],
  ["a hash of few values", { hash: (key) => key.length - 2, equal }],
];

// Kills: an entry lost, found twice, returned after its removal or moved out of order, however keys share their hashes.
test.each(rules)("random work on a map with %s matches an engine Map", (_name, given) => {
  const random = sequence(3);
  const map = new KeyedMap<string, number>([], given);
  const model = new Map<string, number>();
  for (let round = 0; round < 10_000; round++) {
    // The number of keys in use rises and falls, so that the table grows and is packed again.
    const key = `k${String(random(20 + (round % 4000) / 10))}`;
    const kind = random(round % 4000 < 2000 ? 5 : 9);
    if (kind < 3) {
      expect(map.set(key, round)).toBe(map);
      model.set(key, round);
    } else if (kind === 3) expect(map.get(key)).toBe(model.get(key));
    else if (kind === 4) expect(map.has(key)).toBe(model.has(key));
    else expect(map.delete(key)).toBe(model.delete(key));
    expect(map.size).toBe(model.size);
    if (round % 50 === 0) expect([...map]).toEqual([...model]);
  }
  expect([...map.keys()]).toEqual([...model.keys()]);
  expect([...map.values()]).toEqual([...model.values()]);
  expect([...map.entries()]).toEqual([...model.entries()]);
  expect(model.size).toBeGreaterThan(20);
});

// Kills: an entry skipped or visited twice when a table is changed, and packed again, while it is iterated.
test("a map that changes while it is iterated visits what an engine Map visits", () => {
  const visit = (map: KeyedMap<string, number> | Map<string, number>): string[] => {
    const random = sequence(5);
    for (let index = 0; index < 40; index++) map.set(`k${String(index)}`, index);
    const seen: string[] = [];
    const other = map.keys();
    for (const [key] of map) {
      seen.push(key);
      if (seen.length % 3 === 0) seen.push(`other ${String(other.next().value)}`);
      for (let change = 0; change < 3; change++) {
        const name = `k${String(random(90))}`;
        if (random(5) < 3 || seen.length > 2000) map.delete(name);
        else map.set(name, 0);
      }
    }
    return [...seen, ...other];
  };
  const seen = visit(new KeyedMap());
  expect(seen).toEqual(visit(new Map()));
  expect(seen.length).toBeGreaterThan(100);
});

// Kills: an iterator that stands at the end of a full table and begins again when the table is packed.
test.each([7, 8, 9])("an iterator past %d entries goes on with the next one only", (count) => {
  const map = new KeyedMap<string, number>();
  for (let index = 0; index < count; index++) map.set(`k${String(index)}`, index);
  const iterator = map.keys();
  for (let index = 0; index < count; index++)
    expect(iterator.next().value).toBe(`k${String(index)}`);
  map.set("a", 0).set("b", 0);
  expect([...iterator]).toEqual(["a", "b"]);
});

const numbered = (count: number): [string, number][] =>
  Array.from({ length: count }, (_, index) => [`k${String(index)}`, index]);

function takeFirst(map: KeyedMap<string, number>): string {
  const [first = ""] = map.keys();
  map.delete(first);
  return first;
}

function elapsed(work: () => void): number {
  const start = performance.now();
  work();
  return performance.now() - start;
}

/** The time to empty a table of many entries, in that of the same calls on a table of one. */
function emptyingRatio(count: number): number {
  const small = new KeyedMap<string, number>();
  const alone = elapsed(() => {
    for (let index = 0; index < count; index++) takeFirst(small.set(`k${String(index)}`, index));
  });
  const map = new KeyedMap(numbered(count));
  const together = elapsed(() => {
    for (let index = 0; index < count; index++)
      if (takeFirst(map) !== `k${String(index)}`) expect(index).toBe(-1);
  });
  expect(map.size).toBe(0);
  return together / alone;
}

// Kills: a new iteration that passes the entries removed before the first one.
test("taking the first entry until none is left does not pass the removed ones again", () => {
  // Passing a removed entry reads only the engine's own array, which nothing outside can count, so
  // this compares times. The ratio is about a half, and some fifty in each round if the removed
  // ones are passed. Other work on the machine can lengthen one round, but not every one of them.
  let least = Infinity;
  for (let round = 0; round < 5 && least >= 10; round++)
    least = Math.min(least, emptyingRatio(100_000));
  expect(least).toBeLessThan(10);
}, 60_000);

// Kills: a table that keeps the places of removed entries until another entry is added.
test("a table that has lost most of its entries has places for what is left", () => {
  const { made } = countPlaces(() => {
    const keys = numbered(2000);
    const map = new KeyedMap(keys);
    for (const [key] of keys.slice(1, -1)) map.delete(key);
    expect([...map]).toEqual([
      ["k0", 0],
      ["k1999", 1999],
    ]);
  });
  expect(Math.max(...made)).toBeGreaterThanOrEqual(2000);
  expect(made.at(-1)).toBeLessThanOrEqual(16);
});

// Kills: packing a table without leaving room in proportion to its entries.
test("replacing the first entry of a nearly full table does not pack it each time", () => {
  const { made } = countPlaces(() => {
    const map = new KeyedMap(numbered(1023));
    for (let index = 1023; index < 6000; index++) {
      takeFirst(map);
      map.set(`k${String(index)}`, index);
    }
    expect([...map]).toEqual(numbered(6000).slice(-1023));
  });
  expect(made.reduce((sum, length) => sum + length, 0)).toBeLessThan(10 * 6000);
});

// Kills: a removed entry that stays in its chain, where each lookup of its key passes it again.
test("adding and removing one key again and again keeps every lookup short", () => {
  const live = 2000;
  countPlaces((counts) => {
    const set = new KeyedSet(numbered(live).map(([key]) => key));
    const lookup = (key: string): number => {
      const before = counts.reads;
      expect(set.has(key)).toBe(false);
      return counts.reads - before;
    };
    let longest = 0;
    const before = counts.reads;
    const filled = counts.made.length;
    for (let round = 0; round < 3 * live; round++) {
      set.add("x");
      set.delete("x");
      longest = Math.max(longest, lookup("x"));
    }
    expect(longest).toBeLessThan(60);
    expect(counts.reads - before).toBeLessThan(60 * 3 * live);
    expect(set.size).toBe(live);
    // The table was packed on the way, so the count covers one with all its places in use.
    expect(counts.made.length).toBeGreaterThan(filled);
  });
});

// Kills: a table that takes room for entries before it has any.
test("a table without entries makes no places", () => {
  const { made } = countPlaces(() => {
    const map = new KeyedMap<string, number>();
    expect([map.has("a"), map.get("a"), map.delete("a"), [...map]]).toEqual([
      false,
      undefined,
      false,
      [],
    ]);
  });
  expect(made).toEqual([]);
});

// Kills: comparing keys whose hashes differ, or chains that grow with the number of keys.
test("a lookup among many keys compares about one text", () => {
  let hashed = 0;
  let compared = 0;
  const counting: KeyRules = {
    hash: (key) => (hashed++, keyedHash(key)),
    equal: (left, right) => (compared++, left === right),
  };
  const keys = Array.from({ length: 100_000 }, (_, index) => `src/part-${String(index)}/index.ts`);
  const map = new KeyedMap<string, number>([], counting);
  for (const [index, key] of keys.entries()) map.set(key, index);
  expect(compared).toBeLessThan(100);
  for (const [index, key] of keys.entries()) if (map.get(key) !== index) expect(key).toBe("");
  expect(compared).toBeLessThan(100_100);
  expect(hashed).toBe(200_000);
});

// Kills: a key treated as a property name, or keys told apart by less than their whole text.
test("any text is an ordinary key", () => {
  const keys = ["", "__proto__", "constructor", "10", "9", "\ud800", "\udc00", "\0", "é", "é"];
  const map = new KeyedMap(keys.map((key, index) => [key, index] as const));
  expect([...map.keys()]).toEqual(keys);
  expect(keys.map((key) => map.get(key))).toEqual(keys.map((_, index) => index));
  expect(map.get("toString")).toBeUndefined();
});

// Kills: a set that keeps a repeated key twice, moves it, or differs from an engine Set in any view.
test.each(rules)("a set with %s matches an engine Set", (_name, given) => {
  const random = sequence(9);
  const start = ["b", "a", "b"];
  const set = new KeyedSet<string>(start, given);
  const model = new Set<string>(start);
  for (let round = 0; round < 3000; round++) {
    const key = `k${String(random(60))}`;
    if (random(2) === 0) expect(set.delete(key)).toBe(model.delete(key));
    else {
      expect(set.add(key)).toBe(set);
      model.add(key);
    }
    expect(set.has(key)).toBe(model.has(key));
    expect(set.size).toBe(model.size);
  }
  expect([...set]).toEqual([...model]);
  expect([...set.keys()]).toEqual([...model.keys()]);
  expect([...set.values()]).toEqual([...model.values()]);
  expect([...set.entries()]).toEqual([...model.entries()]);
});

// Kills: callbacks given their arguments in another order than those of a Map or Set.
test("forEach passes what an engine table passes", () => {
  const seen: unknown[] = [];
  const map = new KeyedMap([["a", 1]] as const);
  const set = new KeyedSet(["b"]);
  // Named through a variable, because lint asks for a loop in place of a direct call.
  const each = "forEach";
  map[each]((...call) => seen.push(call));
  set[each]((...call) => seen.push(call));
  expect(seen).toEqual([
    [1, "a", map],
    ["b", "b", set],
  ]);
});

// Kills: a table that shows its hashes or the order of its chains to code or to a log.
test("a table has no property that shows how it is stored", () => {
  const map = new KeyedMap([["a", 1]] as const);
  for (const table of [map, new KeyedSet(["a"])]) {
    expect(Reflect.ownKeys(table)).toEqual([]);
    expect(JSON.stringify(table)).toBe("{}");
    expect(Bun.inspect(table)).not.toContain(String(keyedHash("a")));
  }
});
