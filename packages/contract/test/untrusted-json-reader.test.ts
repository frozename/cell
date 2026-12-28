import {
  type BytesToText,
  decodeJsonString,
  JsonEntries,
  type JsonFinding,
  JsonReader,
  type JsonReaderOptions,
  unknownName,
} from "@cell/contract/untrusted";
import { expect, spyOn, test } from "bun:test";

import { keyedHash, TextHash } from "../src/untrusted/keyed-hash.js";
import { countPlaces } from "./untrusted-counted-places.js";
import { damaged, randomJson, spelled, texts } from "./untrusted-json-texts.js";
import { scanJson } from "./untrusted-reference.js";
import { sequence } from "./untrusted-sequence.js";

const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const encode = (text: string): Uint8Array => new TextEncoder().encode(text);
const toText = (json: Uint8Array, start: number, end: number): string =>
  utf8.decode(json.subarray(start, end));

const bounds = { values: 24, depth: 3 };
const build: JsonReaderOptions = {
  mode: "build",
  ...bounds,
  names: ["a", "é", "\ud800", "10", "9", "constructor", "", "b", "\n"],
  maps: ["b", "ab"],
  toText,
};
const check: JsonReaderOptions = { ...build, mode: "check", texts: ["a", "\n", "b"] };
const readNames = new Set([...build.names, ...(build.maps ?? [])]);
const everyName: JsonReaderOptions = {
  ...build,
  names: texts.filter((text) => text !== "__proto__" && text !== unknownName),
  maps: [],
};

type Outcome = { readonly finding: JsonFinding; readonly value: unknown };
const refused: Outcome = { finding: "refused", value: undefined };

function read(
  json: Uint8Array,
  options: JsonReaderOptions,
  step: number,
  hash?: TextHash,
): Outcome {
  const reader = new JsonReader(json, options, hash);
  let finding = reader.step(step);
  while (finding === undefined) finding = reader.step(step);
  return finding === "refused" ? refused : { finding, value: reader.value };
}

const readText = (text: string, options: Partial<JsonReaderOptions> = {}): Outcome =>
  read(encode(text), { ...build, values: 1000, depth: 8, ...options }, 1 << 16);

/** The outcome of the scan with JSON.parse, which the reader replaces. */
function reference(json: Uint8Array): Outcome {
  try {
    const finding = scanJson(json, bounds);
    return finding === "refused" ? refused : { finding, value: JSON.parse(utf8.decode(json)) };
  } catch {
    return refused;
  }
}

/** The value of a valid text with its names replaced, taken from its tokens in their order. */
function replaced(tokens: string[], inMap: boolean): unknown {
  const opener = tokens.shift() ?? "";
  if (opener !== "{" && opener !== "[") return JSON.parse(opener) as unknown;
  const members: [string, unknown][] = [];
  while (tokens[0] !== "}" && tokens[0] !== "]") {
    if (tokens[0] === ",") tokens.shift();
    const name = opener === "[" ? "" : (JSON.parse(tokens.splice(0, 2)[0] ?? "") as string);
    const opensMap = opener === "{" && !inMap && build.maps?.includes(name) === true;
    members.push([name, replaced(tokens, opensMap && tokens[0] === "{")]);
  }
  tokens.shift();
  if (opener === "[") return members.map(([, value]) => value);
  if (inMap) return { entries: [...new Map(members)] };
  return Object.fromEntries(
    members.map(([name, value]) => [readNames.has(name) ? name : unknownName, value]),
  );
}

const tokensOf = (json: string): string[] =>
  json.match(/"(?:\\.|[^"\\])*"|[{}[\],:]|[^\s"{}[\],:]+/g) ?? [];

/** The built value with each JsonEntries shown as a list, its plain objects checked for names. */
function shown(value: unknown): unknown {
  if (value instanceof JsonEntries)
    return { entries: Array.from(value, ([name, member]) => [name, shown(member)]) };
  if (Array.isArray(value)) return value.map(shown);
  if (typeof value !== "object" || value === null) return value;
  if (Object.getPrototypeOf(value) !== Object.prototype) throw new Error("Not a plain object");
  return Object.fromEntries(
    Object.entries(value).map(([name, member]) => {
      if (name !== unknownName && !readNames.has(name)) throw new Error("A name from the text");
      return [name, shown(member)];
    }),
  );
}

/** What check mode keeps of a built value. */
function outermost(value: unknown): unknown {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  return Object.fromEntries(
    Object.entries(value).map(([name, member]) => [
      name,
      check.texts?.includes(name) === true && typeof member === "string" ? member : null,
    ]),
  );
}

function same(json: Uint8Array, actual: unknown, wanted: unknown): void {
  if (!Bun.deepEquals(actual, wanted, true)) expect([json, actual]).toEqual([json, wanted]);
}

/** Compares both modes with the reference. Returns how many maps were built. */
function compare(json: Uint8Array, wanted: Outcome, step: number): number {
  const built = read(json, build, step);
  const checked = read(json, check, step);
  same(json, [built.finding, checked.finding], [wanted.finding, wanted.finding]);
  if (wanted.finding === "refused") return 0;
  const value = shown(built.value);
  same(json, value, replaced(tokensOf(utf8.decode(json)), false));
  same(json, shown(checked.value), outermost(value));
  return JSON.stringify(value).split('{"entries":').length - 1;
}

/** Whether a reader that is told every name builds the value of JSON.parse, in the same order. */
function compareWhole(json: Uint8Array, wanted: Outcome): void {
  const text = JSON.stringify(wanted.value) as string | undefined;
  if (text === undefined || text.includes("__proto__") || text.includes("unknown")) return;
  const whole = read(json, everyName, 1 << 16);
  same(json, whole, wanted);
  same(json, JSON.stringify(whole.value), text);
}

// Kills: any difference from the scan with JSON.parse in what is refused, found or built, for any place a step may end.
test("random texts are read as JSON.parse reads them, whatever the size of a step", () => {
  const random = sequence(7);
  const findings = { refused: 0, repeatedName: 0, unique: 0 };
  let maps = 0;
  for (let round = 0; round < 200_000; round++) {
    const few = Array.from({ length: 6 }, () => texts[random(texts.length)] ?? "");
    const whole = encode(randomJson(random, few, 4));
    const json = random(3) === 0 ? damaged(whole, random) : whole;
    const wanted = reference(json);
    findings[wanted.finding]++;
    for (const step of [1, 7, 64 * 1024]) maps += compare(json, wanted, step);
    // Damage can make a name that is not among the texts.
    if (json === whole) compareWhole(json, wanted);
  }
  expect(Math.min(...Object.values(findings))).toBeGreaterThan(1000);
  expect(maps).toBeGreaterThan(1000);
}, 180_000);

// Kills: a number that may end after a sign, a point or an exponent, or begin with a zero before a digit.
test("every short text of number characters is taken or refused as JSON.parse does", () => {
  let short = [""];
  let accepted = 0;
  for (let length = 1; length <= 6; length++) {
    short = short.flatMap((text) => Array.from("01-+.e", (char) => text + char));
    for (const text of short) {
      const json = encode(length % 2 === 0 ? text : `[${text}]`);
      const wanted = reference(json);
      if (wanted.finding !== "refused") accepted++;
      same(json, read(json, build, 1 + (length % 3)), wanted);
    }
  }
  expect(accepted).toBeGreaterThan(500);
});

// Kills: making a text of each short whole number, or adding up more digits than stay exact.
test("whole numbers are given as JSON.parse gives them, short ones without a text", () => {
  const random = sequence(17);
  const digits = (length: number): string =>
    Array.from({ length }, (_, index) => String(index === 0 ? 1 + random(9) : random(10))).join("");
  let made = 0;
  const counting: BytesToText = (json, start, end) => {
    made++;
    return toText(json, start, end);
  };
  for (let round = 0; round < 20_000; round++) {
    const length = 1 + (round % 25);
    const text = digits(length);
    expect(readText(`[${text},-${text}]`, { toText: counting }).value).toEqual(
      JSON.parse(`[${text},-${text}]`),
    );
    expect(made).toBeLessThanOrEqual(length <= 15 ? 1 : 2);
    made = 0;
  }
});

// Kills: decoding any escape, surrogate or byte sequence unlike JSON.parse, or taking more or less than one whole string.
test("one string token is decoded as JSON.parse decodes it", () => {
  const random = sequence(13);
  let decoded = 0;
  for (let round = 0; round < 60_000; round++) {
    const text = Array.from({ length: random(4) }, () => texts[random(texts.length)] ?? "").join(
      "",
    );
    const token = encode(`"${spelled(text, random)}"`);
    const json = random(2) === 0 ? token : damaged(token, random);
    let wanted: unknown;
    try {
      if (json[0] === 34 && json.at(-1) === 34) wanted = JSON.parse(utf8.decode(json));
    } catch {
      wanted = undefined;
    }
    if (typeof wanted === "string") decoded++;
    else wanted = undefined;
    same(json, decodeJsonString(json, 0, json.length, toText), wanted);
    const inside = Uint8Array.from([44, ...json, 34, 44]);
    same(json, decodeJsonString(inside, 1, 1 + json.length, toText), wanted);
  }
  expect(decoded).toBeGreaterThan(30_000);
  expect(decodeJsonString(encode('"a"'), 0, 4, toText)).toBeUndefined();
});

// Kills: losing, repeating or reordering units where a long text passes from one chunk to the next.
test.each([255, 256, 257, 511, 512, 513, 5000])("a text of %d units is whole", (length) => {
  for (const lead of ["", "\n", "é", "😀", "\ud800"]) {
    const text = (lead + "x\n€".repeat(length)).slice(0, length);
    const value = readText(`{"b":{${JSON.stringify(text)}:${JSON.stringify(text)}}}`).value;
    expect(shown(value)).toEqual({ b: { entries: [[text, text]] } });
    const other = `${text.slice(0, -1)}y`;
    const names = `[{${JSON.stringify(text)}:0,${JSON.stringify(other)}:0}]`;
    expect(readText(names).finding).toBe("unique");
    expect(readText(names.replace(JSON.stringify(other), JSON.stringify(text))).finding).toBe(
      "repeatedName",
    );
    if (length <= 256)
      expect(readText(names, { names: [text] }).value).toEqual([{ [text]: 0, [unknownName]: 0 }]);
  }
});

// Kills: a hash that leaves out the beginning of a long name, so that unlike names must be compared.
test("long names that differ anywhere are told apart without their texts", () => {
  const names = [0, 255, 256, 999].map((at) => `"${"a".repeat(at)}b${"a".repeat(999 - at)}":[]`);
  const toText = (): never => {
    throw new Error("A text was asked for");
  };
  for (const mode of ["check", "build"] as const)
    expect(readText(`{"b":{${names.join(",")}}}`, { mode, toText }).finding).toBe("unique");
});

/** Gives every text the same hash. */
class OneHash extends TextHash {
  override end(): number {
    return 5;
  }
}

// Kills: taking names for the same, or for a known one, by their hash alone.
test("names with equal hashes are told apart by their text", () => {
  const hash = new OneHash(0, 0);
  const options = { ...build, values: 100, depth: 8, names: ["ab", "a", "c"], maps: [] };
  const text = '{"a":1,"c":{"b":2,"ab":3,"d":{"a":4}},"x":5,"\\u0061b":6}';
  expect(read(encode(text), options, 5, hash)).toEqual({
    finding: "unique",
    value: { a: 1, c: { [unknownName]: { a: 4 }, ab: 3 }, [unknownName]: 5, ab: 6 },
  });
  expect(read(encode('[{"x":1,"y":2,"\\u0078":3}]'), options, 5, hash).finding).toBe(
    "repeatedName",
  );
  expect(read(encode('[{"x":1,"y":2,"y":3}]'), options, 5, hash).finding).toBe("repeatedName");
  const map = read(encode('{"m":{"x":1,"y":2,"z":3,"y":4}}'), { ...options, maps: ["m"] }, 5, hash);
  expect((map.value as { m: JsonEntries }).m).toBeInstanceOf(JsonEntries);
  expect([...(map.value as { m: JsonEntries }).m]).toEqual([
    ["x", 1],
    ["y", 4],
    ["z", 3],
  ]);
});

// Kills: losing a name when the table grows, or finding one of a closed object after its names are dropped.
test("many names in one object and in the objects inside it are all held", () => {
  const names = (count: number, inside: string): string =>
    Array.from({ length: count }, (_, index) => `"n${String(index)}":${inside}`).join(",");
  const inner = `{${names(40, "0")}}`;
  const find = (json: string): JsonFinding => readText(json, { values: 1_000_000 }).finding;
  expect(find(`{${names(3000, inner)}}`)).toBe("unique");
  for (const index of [0, 31, 32, 1499, 2999])
    expect(find(`{${names(3000, inner)},"n${String(index)}":0}`)).toBe("refused");
  expect(find(`[{${names(3000, "0")},"n2999":0}]`)).toBe("repeatedName");
});

// Kills: giving up the comparison of outermost names once a nested object has repeated one.
test("a repeated outermost name is refused after a repeated nested one", () => {
  expect(readText('{"a":{"c":1,"c":2},"d":3}').finding).toBe("repeatedName");
  expect(readText('{"a":{"c":1,"c":2},"d":3,"d":4}').finding).toBe("refused");
});

// Kills: counting other values than the limits were set for, or going on past a limit.
test("values and nesting are limited as they are counted", () => {
  const bounded = (json: string, values: number, depth = 8): boolean =>
    readText(json, { values, depth }).finding !== "refused";
  for (const [json, values] of [
    ["[0,0,0]", 4],
    ['{"a":0,"b":[0,{"c":0}]}', 6],
    ["[[0],[0]]", 5],
    ['[",,[[{{",0]', 3],
  ] as const) {
    expect(bounded(json, values)).toBe(true);
    expect(bounded(json, values - 1)).toBe(false);
  }
  expect(bounded("[".repeat(8) + "]".repeat(8), 100)).toBe(true);
  expect(bounded("[".repeat(9) + "]".repeat(9), 100)).toBe(false);
  expect(bounded("[[],[],[],[]]", 100, 2)).toBe(true);
  const reader = new JsonReader(encode("[".repeat(1000)), build);
  expect(reader.step(bounds.depth)).toBeUndefined();
  expect(reader.step(1)).toBe("refused");
  expect(reader.step(1)).toBe("refused");
});

// Kills: a list of pairs, or any object outside the named places, taken for the members of a map.
test("only the object of a map name is given as entries", () => {
  const { value } = readText(
    '{"b":{"x":1,"10":2,"__proto__":{"a":{"y":3}},"x":4},"a":{"b":[{"a":5}],"ab":{}},"é":[["a","b"]]}',
  );
  expect(shown(value)).toEqual({
    b: {
      entries: [
        ["x", 4],
        ["10", 2],
        ["__proto__", { a: { [unknownName]: 3 } }],
      ],
    },
    a: { b: [{ a: 5 }], ab: { entries: [] } },
    é: [["a", "b"]],
  });
  const { b } = value as { b: JsonEntries };
  expect(b).toBeInstanceOf(JsonEntries);
  expect(b.size).toBe(3);
  expect(readText('{"b":[["x","1"]]}').value).toEqual({ b: [["x", "1"]] });
});

// Kills: turning any text into a string in check mode besides the ones asked for, or keeping other values.
test("check mode makes strings of the asked texts only", () => {
  const asked: string[] = [];
  const text =
    '{"verb":"exec","args":{"verb":"no","env":{"A":"1"},"n":[12,true]},"token":"t\\n","more":"no"}';
  const { finding, value } = readText(text, {
    mode: "check",
    names: ["args"],
    texts: ["verb", "token"],
    toText: (json, start, end) => {
      asked.push(toText(json, start, end));
      return toText(json, start, end);
    },
  });
  expect(finding).toBe("unique");
  expect(value).toEqual({ verb: "exec", args: null, token: "t\n", [unknownName]: null });
  expect(asked).toEqual(["exec", "t"]);
  const outer = (json: string): unknown =>
    readText(json, { mode: "check", names: [], texts: ["verb"] }).value;
  expect(outer('{"verb":5}')).toEqual({ verb: null });
  expect(outer('["verb","exec"]')).toBeNull();
  expect(outer('"exec"')).toBeNull();
});

/** The bytes, counting every read of one. */
function counted(bytes: Uint8Array): { json: Uint8Array; reads: () => number } {
  let reads = 0;
  const json = new Proxy(bytes, {
    get(target, key): unknown {
      if (typeof key === "string" && /^\d+$/.test(key)) reads++;
      const value: unknown = Reflect.get(target, key, target);
      return typeof value === "function" ? (value.bind(target) as unknown) : value;
    },
  });
  return { json, reads: () => reads };
}

const size = 20_000;
const manyNames = Array.from({ length: size / 10 }, (_, index) => `"${String(index)}":0`).join(",");

// Kills: holding a text that is too long until its end, moving its limit by one, or applying it to anything but the asked texts.
test("an asked text past its limit is refused in the step that passes it", () => {
  const limited: JsonReaderOptions = { ...check, textBytes: 12, depth: 8 };
  for (const text of ["a".repeat(12), "\\u0061\\u0061", "é".repeat(6)]) {
    expect(read(encode(`{"a":"${text}"}`), limited, 1).finding).toBe("unique");
    expect(read(encode(`{"a":"${text}."}`), limited, 1).finding).toBe("refused");
  }
  const long = "a".repeat(100);
  for (const json of [`"${long}"`, `{"${long}":0}`, `{"c":"${long}"}`, `{"a":["${long}"]}`])
    expect(read(encode(json), limited, 7).finding).toBe("unique");
  expect(read(encode(`{"a":"${long}"}`), { ...limited, mode: "build" }, 7).finding).toBe("unique");
  for (const text of [long, `\\n${long}`]) {
    const reader = new JsonReader(encode(`{"a":"${text}"}`), limited);
    expect(reader.step(6 + 12)).toBeUndefined();
    expect(reader.step(1)).toBe("refused");
  }
});

// Kills: holding a number that is too long until its end, moving its limit by one, or missing one that ends the text.
test.each([build, check])(
  "a number past its limit is refused in the step that passes it",
  (mode) => {
    const limited: JsonReaderOptions = { ...mode, numberBytes: 12, depth: 8 };
    for (const number of ["1".repeat(12), `-1.5e${"0".repeat(7)}`, `0.${"0".repeat(10)}`])
      for (const [open, close] of [
        ["", ""],
        ["[", "]"],
        ["[", " ]"],
        ['{"a":', "}"],
      ] as const)
        for (const step of [1, 7, 100]) {
          expect(read(encode(`${open}${number}${close}`), limited, step).finding).toBe("unique");
          expect(read(encode(`${open}${number}0${close}`), limited, step).finding).toBe("refused");
        }
    const reader = new JsonReader(encode(`[${"1".repeat(100)}]`), limited);
    expect(reader.step(1 + 12)).toBeUndefined();
    expect(reader.step(1)).toBe("refused");
  },
);

// Kills: a step that reads on past its bytes, or work that is done again for bytes read before.
test.each([
  ["plain text", `"${"a".repeat(size)}"`],
  ["escapes", `"${"\\n".repeat(size / 2)}"`],
  ["characters of several bytes", `"${"é".repeat(size / 2)}"`],
  ["an escaped name", `{"${"\\u0061".repeat(size / 6)}":0}`],
  ["a long name", `{"${"a".repeat(size)}":0}`],
  ["many names", `[{${manyNames}},{${manyNames}}]`],
  ["many repeated names", `[{${'"a":0,'.repeat(size / 6)}"a":0}]`],
  ["a map", `{"b":{${manyNames}}}`],
  ["a long name of a map", `{"b":{"${"a".repeat(size)}":0}}`],
  ["an escaped name of a map", `{"b":{"${"\\u0061".repeat(size / 6)}":0}}`],
  ["a number", `[${"1".repeat(size)}]`],
  ["space after a name", `{"a"${" ".repeat(size)}:0}`],
  ["brackets", `[${"[],".repeat(size / 3)}0]`],
])("reading %s takes a few reads of each byte in each step", (_name, text) => {
  const { json, reads } = counted(encode(text));
  const reader = new JsonReader(json, { ...build, values: size, depth: 8 });
  let finding: JsonFinding | undefined;
  let steps = 0;
  while (finding === undefined) {
    const before = reads();
    finding = reader.step(100);
    expect(reads() - before).toBeLessThan(4 * 100);
    steps++;
  }
  expect(finding).not.toBe("refused");
  expect(steps).toBe(Math.ceil(json.length / 100));
});

const longNames = [
  `"${"a".repeat(size)}"`,
  `"${"\\u0061".repeat(size / 6)}"`,
  `"${"é".repeat(size)}"`,
];

// Kills: comparing whole names in one step, not counting what is read again, or counting it against the bytes left in the text.
test.each(longNames.flatMap((name) => [build, check].map((options) => [name, options] as const)))(
  "a long repeated name is compared over several steps",
  (name, options) => {
    for (const [text, wanted] of [
      [`{"b":{${name}:0,${name}:0}}`, "repeatedName"],
      [`{"a":{${name}:0,${name}:0}}`, "repeatedName"],
      [`{${name}:0,${name}:0}`, "refused"],
      [`[{${name}:0,${name}`, "refused"],
      [`[{${name}:0,${name}:0`, "refused"],
    ] as const) {
      const { json, reads } = counted(encode(text));
      const reader = new JsonReader(json, { ...options, values: 10, depth: 8 });
      let finding: JsonFinding | undefined;
      let steps = 0;
      while (finding === undefined) {
        const before = reads();
        finding = reader.step(100);
        expect(reads() - before).toBeLessThan(4 * 100);
        steps++;
      }
      expect(finding).toBe(wanted);
      expect(steps).toBeLessThanOrEqual(Math.ceil((2 * json.length) / 100));
    }
  },
);

// Kills: hashing the name of a map again, as a whole, when its value is put in its place.
test("the names of a map are hashed only while they are read", () => {
  const reader = new JsonReader(encode('{"b":{"y":{"a":2},"x":1,"y":3}}'), {
    ...build,
    values: 10,
  });
  const whole = spyOn(TextHash.prototype, "of");
  try {
    expect(reader.step(100)).toBe("repeatedName");
    expect(whole).not.toHaveBeenCalled();
  } finally {
    whole.mockRestore();
  }
  expect(shown(reader.value)).toEqual({
    b: {
      entries: [
        ["y", 3],
        ["x", 1],
      ],
    },
  });
});

// Kills: preparing lists of names again for each text, or taking those of other lists or another hash.
test("readers with the same lists of names prepare them once", () => {
  const lists = { names: ["a", "9"], maps: ["b"] };
  const text = '{"a":1,"9":{"b":2},"b":{"x":3},"c":4}';
  const whole = spyOn(TextHash.prototype, "of");
  let first: Outcome;
  let second: Outcome;
  try {
    first = readText(text, lists);
    expect(whole).toHaveBeenCalledTimes(3);
    second = readText(text, lists);
    expect(whole).toHaveBeenCalledTimes(3);
  } finally {
    whole.mockRestore();
  }
  expect(shown(second.value)).toEqual(shown(first.value));
  const { names } = lists;
  expect(readText(text, { names, maps: [] }).value).toEqual({
    ...{ a: 1, 9: { [unknownName]: 2 }, [unknownName]: 4 },
  });
  const asked = readText('{"a":"x","9":"y"}', { mode: "check", ...lists, texts: ["9"] });
  expect(asked.value).toEqual({ a: null, 9: "y" });
  const others = { ...build, ...lists, values: 100, depth: 8 };
  expect(shown(read(encode(text), others, 100, new TextHash(1, 2)).value)).toEqual(
    shown(first.value),
  );
});

// Kills: hashing the names of every object of a list although they come in the same order.
test.each([build, check])(
  "names that come in the same order again are not hashed again",
  (mode) => {
    const text = `[${'{"a":0,"b":1,"9":[{"a":2}]},'.repeat(1000)}0]`;
    const hashed = spyOn(TextHash.prototype, "begin");
    try {
      const options = { ...mode, values: 10_000, depth: 8 };
      expect(read(encode(text), options, 1 << 16).finding).toBe("unique");
      expect(hashed.mock.calls.length).toBeLessThan(50);
    } finally {
      hashed.mockRestore();
    }
  },
);

// Kills: taking a longer name, a name of a map or bytes that are not UTF-8 for the name expected
// next, reading past the step for it, not finding that it is repeated, or giving its text a meaning that only the
// outermost object has.
test("a name is taken for the one expected next only if a text spells just that name", () => {
  const value = (json: string, options: Partial<JsonReaderOptions> = {}): unknown =>
    shown(readText(json, options).value);
  expect(value('[{"a":1},{"ab":2},{"a":3},{"\\u0061":4},{"b":5,"a":6},{"a":7,"b":8}]')).toEqual([
    ...[{ a: 1 }, { ab: 2 }, { a: 3 }, { a: 4 }, { b: 5, a: 6 }, { a: 7, b: 8 }],
  ]);
  expect(value('[{"a":1},{"b":{"a":2,"a":3,"c":4}}]')).toEqual([
    ...[{ a: 1 }, { b: { entries: [...[["a", 3]], ["c", 4]] } }],
  ]);
  expect(readText('[{"a":1},{"a":1,"a":2}]').finding).toBe("repeatedName");
  expect(readText('{"a":1,"a":2}').finding).toBe("refused");
  for (const name of ["é", "\n"]) {
    const bytes = encode(`[{${JSON.stringify(name)}:1},{"?":2}]`);
    bytes[bytes.indexOf(63)] = name.charCodeAt(0);
    expect(read(bytes, build, 100).finding).toBe("refused");
  }
  const single = new JsonReader(encode('[{"":1},{"":1}]'), build);
  for (let byte = 0; byte < 14; byte++) expect(single.step(1)).toBeUndefined();
  expect(single.step(1)).toBe("unique");
  const asked = { ...check, textBytes: 1 };
  expect(value('{"a":"x","b":[{"a":"long"}]}', asked)).toEqual({ a: "x", b: null });
});

// Kills: storing the names of a map without the hashes they were read with, so that they share a chain.
test("a map of many names is built without passing its other names", () => {
  const count = 10_000;
  const names = Array.from({ length: count }, (_, index) => `"${String(index)}":0`).join(",");
  const { reads } = countPlaces(() => {
    const { value } = readText(`{"b":{${names}}}`, { values: count + 2 });
    expect((value as { b: JsonEntries }).b.size).toBe(count);
  });
  expect(reads).toBeLessThan(60 * count);
});

// Kills: giving a value that was not read to its end, or that was refused.
test("a reader gives no value until the text is accepted", () => {
  const reader = new JsonReader(encode('{"a":1}'), build);
  expect(() => reader.value).toThrow(TypeError);
  expect(reader.step(6)).toBeUndefined();
  expect(() => reader.value).toThrow(TypeError);
  expect(reader.step(1)).toBe("unique");
  expect(reader.value).toEqual({ a: 1 });
  const cut = new JsonReader(encode('{"a":1'), build);
  expect(cut.step(100)).toBe("refused");
  expect(() => cut.value).toThrow(TypeError);
});

// Kills: a step that reads nothing and so never ends, or a name that sets a prototype or cannot be matched.
test("a step without bytes and a name that cannot be read are errors", () => {
  const reader = new JsonReader(encode("0"), build);
  for (const bytes of [0, -1, NaN, 0.5]) expect(() => reader.step(bytes)).toThrow(RangeError);
  expect(reader.step(Infinity)).toBe("unique");
  for (const name of ["__proto__", unknownName, "a".repeat(257)])
    for (const key of ["names", "maps", "texts"])
      expect(() => new JsonReader(encode("0"), { ...build, [key]: [name] })).toThrow(TypeError);
});

// Kills: hashes that a log of the reader would show, wherever it stands and whatever it has found.
test.each([build, check])("a reader does not show its hashes", (options) => {
  for (const text of ['{"a":{"b":{"constructor":1}},"9":tru}', '{"b":{"a":{"9":0,"9":1}}}']) {
    const reader = new JsonReader(encode(text), { ...options, depth: 8 });
    for (let steps = 0; steps < text.length + 9; steps++) {
      const shownText = Bun.inspect(reader, { depth: 20 });
      expect(shownText).not.toContain("hash");
      for (const name of ["a", "b", "9", "constructor"])
        expect(shownText).not.toContain(String(keyedHash(name)));
      reader.step(1);
    }
  }
});

// Kills: a log of the reader that shows the bytes it reads or a text it was asked for.
test.each([build, check])("a reader does not show the text it reads", (options) => {
  const reader = new JsonReader(encode('{"a":"private words"}'), options);
  for (let steps = 0; steps < 30; steps++) {
    const shownText = Bun.inspect(reader, { depth: 20 });
    expect(shownText).not.toContain("private words");
    expect(shownText).not.toContain("Uint8Array");
    reader.step(1);
  }
  expect(reader.value).toEqual({ a: "private words" });
});
