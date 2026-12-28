import { expect, test } from "bun:test";

import { type JsonFinding, scanJson } from "../src/data-plane/json-scan.js";
import { encode } from "./data-plane-fixtures.js";

const bounds = { values: 24, depth: 3 };

/** A generator with a fixed sequence, so that a failure repeats. */
function sequence(seed: number): (below: number) => number {
  let state = seed;
  return (below) => {
    state = (Math.imul(state, 1_103_515_245) + 12_345) >>> 0;
    return Math.floor((state / 2 ** 32) * below);
  };
}

type Json = { readonly names: readonly unknown[]; readonly items: readonly Json[] };

/** Reads the value at the front of the tokens, keeping the name of every member. */
function read(tokens: string[]): Json {
  const names: unknown[] = [];
  const items: Json[] = [];
  const opener = tokens.shift();
  if (opener !== "{" && opener !== "[") return { names, items };
  while (tokens[0] !== "}" && tokens[0] !== "]") {
    if (tokens[0] === ",") tokens.shift();
    if (opener === "{") names.push(JSON.parse(tokens.splice(0, 2)[0] ?? ""));
    items.push(read(tokens));
  }
  tokens.shift();
  return { names, items };
}

const isRepeated = ({ names }: Json): boolean => new Set(names).size !== names.length;
const all = (json: Json): Json[] => [json, ...json.items.flatMap(all)];

/** Levels of brackets; the scan counts an empty array or object as one too. */
function levels(json: string): number {
  let open = 0;
  let most = 0;
  for (const [token] of json.matchAll(/"(?:\\.|[^"\\])*"|[{}[\]]/g)) {
    if (token === "{" || token === "[") most = Math.max(most, ++open);
    else if (token === "}" || token === "]") open--;
  }
  return most;
}

/** The finding from the definition: the whole text parsed, and every name decoded. */
function expected(json: string): JsonFinding {
  const tokens = json.match(/"(?:\\.|[^"\\])*"|[{}[\],:]|[^\s"{}[\],:]+/g) ?? [];
  const brackets = tokens.filter((token) => token === "{" || token === "[").length;
  const values = 1 + brackets + tokens.filter((token) => token === ",").length;
  const root = read(tokens);
  if (values > bounds.values || levels(json) > bounds.depth || isRepeated(root)) return "refused";
  return all(root).some(isRepeated) ? "repeatedName" : "unique";
}

const unit = (code: number): string => `\\u${code.toString(16).padStart(4, "0")}`;

/** Spells the same text in another way, or in the same one. */
function spelled(text: string, random: (below: number) => number): string {
  let out = "";
  for (const char of text) {
    const plain = JSON.stringify(char).slice(1, -1);
    const units = Array.from({ length: char.length }, (_, index) => unit(char.charCodeAt(index)));
    const escapes = units.map((escape) => (random(2) === 0 ? escape : escape.toUpperCase()));
    out += random(3) === 0 ? escapes.join("").replaceAll("\\U", "\\u") : plain;
  }
  return out;
}

const texts = [
  ...["", "a", "b", "ab", '"', "\\", "\\u0061", "/", "\n", "\t", "\b\f\r", "\0", "u0061"],
  ...["é", "e\u0301", "€", "\u07ff", "\u0800", "\uffff", "😀", "\ud83d", "\ude00", "\ude00\ud83d"],
  ...["\ud83d😀", "\ufffd", "\ud800", "{,[", "}", "]", ":", "__proto__"],
];

/** Takes its strings from a few texts, so that names meet often. */
function randomJson(
  random: (below: number) => number,
  few: readonly string[],
  depth: number,
): string {
  const space = (): string => " \n\t\r".charAt(random(12));
  const text = (): string => `"${spelled(few[random(few.length)] ?? "", random)}"`;
  const kind = depth === 4 ? 3 : random(depth === 0 ? 2 : 5);
  if (kind === 0) return ["0", "-1.5e3", "true", "null"][random(4)] ?? "0";
  if (kind === 1) return text();
  const items = Array.from({ length: random(4) }, () => {
    const value = `${space()}${randomJson(random, few, depth - 1)}${space()}`;
    return kind === 2 ? value : `${space()}${text()}${space()}:${value}`;
  });
  return kind === 2 ? `[${items.join(",")}]` : `{${items.join(",") || space()}}`;
}

// Kills: a finding that differs from the definition for any mix of nesting, spacing and spelling.
test("random JSON gets the finding its decoded names and values give", () => {
  const random = sequence(7);
  const findings = { refused: 0, repeatedName: 0, unique: 0 };
  for (let round = 0; round < 60_000; round++) {
    const few = Array.from({ length: 6 }, () => texts[random(texts.length)] ?? "");
    const json = randomJson(random, few, 4);
    const finding = scanJson(encode(json), bounds);
    if (finding !== expected(json)) expect([json, finding]).toEqual([json, expected(json)]);
    findings[finding]++;
  }
  expect(Math.min(...Object.values(findings))).toBeGreaterThan(1000);
});

// Kills: comparing the spelling of names, decoding any escape unlike JSON.parse, or joining lone surrogates that differ.
test("two names are the same exactly when JSON.parse gives the same string", () => {
  const random = sequence(11);
  for (const left of texts) {
    for (const right of texts) {
      for (let round = 0; round < 4; round++) {
        const names = `{"${spelled(left, random)}":0,"${spelled(right, random)}":0}`;
        const parsed: unknown = JSON.parse(names);
        const repeated = Object.keys(parsed as object).length === 1;
        if ((scanJson(encode(`[${names}]`), bounds) === "repeatedName") !== repeated)
          expect(names).toBe("");
        expect(repeated).toBe(left === right);
      }
    }
  }
});

// Kills: losing a name when the table grows, or finding one of a closed object after its names are dropped.
test("many names in one object and in the objects inside it are all held", () => {
  const large = { values: 1_000_000, depth: 8 };
  const names = (count: number, inside: string): string =>
    Array.from({ length: count }, (_, index) => `"n${String(index)}":${inside}`).join(",");
  const inner = `{${names(40, "0")}}`;
  const scan = (json: string): JsonFinding => scanJson(encode(json), large);
  expect(scan(`{${names(3000, inner)}}`)).toBe("unique");
  for (const index of [0, 31, 32, 1499, 2999])
    expect(scan(`{${names(3000, inner)},"n${String(index)}":0}`)).toBe("refused");
  expect(scan(`[{${names(3000, "0")},"n2999":0}]`)).toBe("repeatedName");
});

// Kills: hanging or throwing past the end on a text cut anywhere, which JSON.parse then refuses.
test("a text cut at any place is scanned to its end", () => {
  const json = encode('{"a\\u00e9\\ud83d\\ude00":[{"b":"\\\\"},{"b":1}],"é":{"c":0,"\\u0063":1}}');
  for (let length = 0; length < json.length; length++) {
    let failed = false;
    try {
      scanJson(json.subarray(0, length), bounds);
    } catch (error) {
      failed = !(error instanceof SyntaxError || error instanceof TypeError);
    }
    expect(failed).toBe(false);
  }
  expect(scanJson(json, bounds)).toBe("repeatedName");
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

// Kills: looking ahead from each string or name, or reading a string again for each of its escapes.
test.each([
  ["plain text", `"${"a".repeat(size)}"`],
  ["escapes", `"${"\\n".repeat(size / 2)}"`],
  ["an escaped name", `{"${"\\u0061".repeat(size / 6)}":0}`],
  ["a long name", `{"${"a".repeat(size)}":0}`],
  ["many names", `[{${manyNames}},{${manyNames}}]`],
  ["many repeated names", `[{${'"a":0,'.repeat(size / 6)}"a":0}]`],
  ["space after a name", `{"a"${" ".repeat(size)}:0}`],
  ["space after many strings", `[${`"a"${" ".repeat(20)},`.repeat(size / 24)}0]`],
  ["brackets", "[]".repeat(size / 2)],
])("reading %s takes a few reads of each byte", (_name, text) => {
  const { json, reads } = counted(encode(text));
  expect(scanJson(json, { values: size, depth: 8 })).not.toBe("refused");
  expect(reads()).toBeLessThan(4 * text.length);
});
