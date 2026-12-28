import { JsonReader } from "@cell/contract/untrusted";
import { Buffer } from "node:buffer";

interface JsonShape {
  /** The property names the caller looks at; every other one becomes a fixed name. */
  readonly names: readonly string[];
  /** Names whose objects are given as JsonEntries. */
  readonly maps?: readonly string[];
  /** The most arrays and objects that may be open at once. */
  readonly depth: number;
}

const noMaps: readonly string[] = [];
const openArray = 91;
const closeArray = 93;

/** Reads one JSON text in steps, for `jsonValue` to take. */
export function jsonReader(
  json: Uint8Array,
  { names, maps = noMaps, depth }: JsonShape,
): JsonReader {
  // The reader refuses a repeated name in the outermost object only. In an array the text's own
  // object is a nested one, and keeps the last value of such a name as JSON.parse does.
  const text = Buffer.allocUnsafe(json.length + 2);
  text[0] = openArray;
  text.set(json, 1);
  text[json.length + 1] = closeArray;
  return new JsonReader(text, {
    mode: "build",
    values: Number.MAX_SAFE_INTEGER,
    depth: depth + 1,
    names,
    maps,
    toText: (_json, start, end) => text.toString("utf8", start, end),
  });
}

/** The value of a text that was read to its end. Throws unless it was one JSON value. */
export function jsonValue(reader: JsonReader): unknown {
  const { value } = reader;
  if (!Array.isArray(value) || value.length !== 1) throw new TypeError("Expected one JSON value");
  return value[0] as unknown;
}

/** Reads one JSON text at once, for a process that does nothing else meanwhile. */
export function parseJson(json: Uint8Array, shape: JsonShape): unknown {
  const reader = jsonReader(json, shape);
  while (reader.step(Number.MAX_SAFE_INTEGER) === undefined);
  return jsonValue(reader);
}
