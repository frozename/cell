import { ControlProceduresSchema } from "@cell/contract";
import * as contract from "@cell/contract";
import { unknownName } from "@cell/contract/untrusted";
import { expect, test } from "bun:test";

import {
  decodeDiscoveryJson,
  decodeLocalJson,
  decodeReplyJson,
  decodeWireJson,
  replyNames,
} from "../src/json.js";
import { referenceJson } from "./json-reference.js";

type Outcome = { readonly value: unknown } | "refused";

function outcome(decode: (text: string) => unknown, text: string): Outcome {
  try {
    return { value: decode(text) };
  } catch {
    return "refused";
  }
}

function randomFrom(seed: number): (below: number) => number {
  let state = seed;
  return (below) => {
    state = (Math.imul(state, 1_103_515_245) + 12_345) >>> 0;
    return (state >>> 8) % below;
  };
}

const strings = [
  ...['"a"', '"\\u0061"', '"b"', '"contract"', '"contr\\u0061ct"', '"protocol"', '"node"', '""'],
  ...['"10"', '"9"', '"constructor"', '"\\ud800"', '"\ud800"', '"\udc01"', '"\ud83d\ude00"'],
  ...['"\\ud83d\ude00"', '"\ufeffa"', '"a\\"b"', '"{,}"', '"a:"', '"\\\\"'],
];
const plains = ["0", "-0", "1.5e3", "true", "false", "null", "12345678901234567890"];

function randomText(random: (below: number) => number, depth: number): string {
  const pick = (from: readonly string[]): string => from[random(from.length)] ?? "0";
  const space = pick(["", "", " ", "\n", "\t "]);
  const kind = random(depth === 0 ? 2 : 5);
  if (kind === 0) return pick(plains);
  if (kind === 1) return pick(strings);
  const items = Array.from({ length: random(4) }, () => {
    const value = randomText(random, depth - 1);
    return kind === 2 ? value : `${pick(strings)}${space}:${space}${value}`;
  });
  return kind === 2 ? `[${items.join(`${space},`)}]` : `{${space}${items.join(",")}}`;
}

/** Texts of every shape, some of them with one place changed. */
function* randomTexts(count: number): Generator<string> {
  const random = randomFrom(7);
  for (let index = 0; index < count; index++) {
    const text = randomText(random, 4);
    yield text;
    const at = random(text.length + 1);
    const piece = ["", ",", "]", "[", "}", '"', "\\", "\ud800", "\ufeff", "1"][random(10)] ?? "";
    yield text.slice(0, at) + piece + text.slice(at + random(2));
  }
}

const edges = [
  ...["", " ", "1,2", "{},{}", "{}],[{}", "]", "[", "\ufeff{}", "{}\ufeff", '"\\\ud800"'],
  ...['"\\\\\ud800"', '{"a":1,"a":2}', '[{"a":1,"\\u0061":2}]', '{"\ud800":1,"\ud801":2}'],
  ...['{"a":{"b":1},"c":{"b":1}}', '{"a":1,"nested":[{"a":1}]}', "\u00a0{}", '"\n"', "01"],
];

// Kills: a decoder that accepts, refuses or changes a text that JSON.parse and the check for
// repeated names treat in another way, or that loses a name or a lone surrogate.
test("decoded texts equal those of JSON.parse without repeated names", () => {
  let refused = 0;
  let count = 0;
  for (const text of [...edges, ...randomTexts(20_000)]) {
    const expected = outcome(referenceJson, text);
    const wire = outcome(decodeWireJson, text);
    const local = outcome(decodeLocalJson, text);
    if (!Bun.deepEquals([wire, local], [expected, expected], true))
      expect({ text, wire, local }).toEqual({ text, wire: expected, local: expected });
    if (expected === "refused") refused++;
    count++;
  }
  expect(refused).toBeGreaterThan(count / 10);
  expect(refused).toBeLessThan((count * 9) / 10);
});

const versionKeys = new Set(["contract", "protocol"]);

const kindOf = (value: unknown): unknown =>
  Array.isArray(value) ? "array" : typeof value === "object" && value !== null ? "object" : value;

/** The version members, without what is nested in them. */
function versions(result: Outcome): unknown {
  if (result === "refused") return result;
  const { value } = result;
  if (typeof value !== "object" || value === null || Array.isArray(value)) return kindOf(value);
  return Object.entries(value)
    .filter(([name]) => versionKeys.has(name))
    .map(([name, held]) => [name, kindOf(held)])
    .sort();
}

// Kills: a version check that refuses a name repeated elsewhere, accepts a repeated version, or
// reads one from a nested object.
test("a discovery text equals that of JSON.parse in its version members", () => {
  const cases = [
    '{"contract":"v2","x":1,"x":2}',
    '{"contract":"v2","\\u0063ontract":"v1"}',
    '{"contract":"v2","a":{"contract":1,"contract":2}}',
    '[{"contract":"v2"}]',
    '{"a":[{"contract":1}],"contract":"v1"}',
  ];
  for (const text of [...cases, ...edges, ...randomTexts(20_000)]) {
    const expected = versions(outcome((given) => referenceJson(given, versionKeys), text));
    const actual = versions(outcome((given) => decodeDiscoveryJson(given, versionKeys), text));
    if (!Bun.deepEquals(actual, expected, true))
      expect({ text, actual }).toEqual({ text, actual: expected });
  }
  expect(
    versions(outcome((text) => decodeDiscoveryJson(text, versionKeys), cases[0] ?? "")),
  ).toEqual([["contract", "v2"]]);
});

/** Every property name of a schema and the schemas in it. */
function schemaNames(schema: unknown, seen = new Set<unknown>()): Set<string> {
  const names = new Set<string>();
  if (typeof schema !== "object" || schema === null || seen.has(schema)) return names;
  seen.add(schema);
  const { shape, def } = schema as { shape?: object; def?: Record<string, unknown> };
  for (const name of Object.keys(shape ?? {})) names.add(name);
  const inner = [shape, def?.["items"], def?.["options"]].flatMap((held) =>
    typeof held === "object" && held !== null ? (Object.values(held) as unknown[]) : [],
  );
  for (const key of ["innerType", "element", "in", "out", "left", "right", "keyType", "valueType"])
    inner.push(def?.[key]);
  for (const held of inner) for (const name of schemaNames(held, seen)) names.add(name);
  return names;
}

const { shape: procedures } = ControlProceduresSchema;
const replySchemas: readonly unknown[] = [
  contract.StreamResultSchema,
  ...Object.values(procedures).map(({ shape }) =>
    "response" in shape ? shape.response : shape.event,
  ),
  ...Object.entries(contract)
    .filter(([name]) => name.endsWith("ResponseSchema"))
    .map(([, schema]) => schema),
];

// Kills: a reply schema that gains a name the decoder does not know, so that valid replies are
// refused, or a list that keeps names no reply has.
test("the reply names are those of the reply schemas and the envelope", () => {
  const envelope = ["code", "data", "error", "message", "result"];
  const names = new Set(replySchemas.flatMap((schema) => [...schemaNames(schema)]));
  expect(names.size).toBeGreaterThan(90);
  expect([...replyNames].sort()).toEqual([...new Set([...names, ...envelope])].sort());
});

// Kills: a reply decoder that turns a name of the text into a property name.
test("a reply keeps no name of its own", () => {
  expect(decodeReplyJson('{"node":"a","sample":1,"kind":{"other":[{"class":2}]}}')).toEqual({
    node: "a",
    [unknownName]: 1,
    kind: { [unknownName]: [{ class: 2 }] },
  });
  expect(() => decodeReplyJson('{"sample":1,"sample":2}')).toThrow("Duplicate JSON key");
});

const named = (count: number, name = "name"): string =>
  JSON.stringify(
    Object.fromEntries(Array.from({ length: count }, (_, at) => [name + String(at), at])),
  );

// Kills: dropping the bound on the names of a text that become property names, or refusing a text
// for having more of them.
test("a wire text keeps a bounded number of its own names", () => {
  expect(decodeWireJson(named(512))).toEqual(JSON.parse(named(512)));
  expect(decodeWireJson(named(513))).toEqual({ [unknownName]: 512 });
  expect(decodeWireJson(`{"${"a".repeat(256)}":1}`)).toEqual({ ["a".repeat(256)]: 1 });
  expect(decodeWireJson(`{"${"a".repeat(257)}":1}`)).toEqual({ [unknownName]: 1 });
  expect(decodeWireJson('{"__proto__":{"a":1},"a":2}')).toEqual({ [unknownName]: { a: 1 }, a: 2 });
});

const nested = (depth: number): string => "[".repeat(depth) + "]".repeat(depth);

// Kills: reading a reply of any depth, or limiting the depth of the user's own files.
test("only a text from a node has a limit on its depth", () => {
  expect(decodeWireJson(nested(64))).toEqual(JSON.parse(nested(64)));
  expect(() => decodeWireJson(nested(65))).toThrow("Invalid JSON");
  expect(() => decodeReplyJson(nested(65))).toThrow("Invalid JSON");
  expect(() => decodeDiscoveryJson(nested(65), versionKeys)).toThrow("Invalid JSON");
  expect(decodeLocalJson(nested(1000))).toEqual(JSON.parse(nested(1000)));
  expect(decodeLocalJson(named(1000))).toEqual(JSON.parse(named(1000)));
});

// Kills: comparing a name of the user's own file with those of the objects around its own, which
// takes far longer than a test may.
test("a file may use one name at every depth", () => {
  const depth = 100_000;
  const nest = (inner: string): string => '{"a":'.repeat(depth) + inner + "}".repeat(depth);
  let value = decodeLocalJson(nest("0"));
  let found = 0;
  for (; typeof value === "object" && value !== null && "a" in value; found++) value = value.a;
  expect([found, value]).toEqual([depth, 0]);
  expect(() => decodeLocalJson(nest('{"a":1,"b":[{"a":1}],"a":2}'))).toThrow("Duplicate JSON key");
});
