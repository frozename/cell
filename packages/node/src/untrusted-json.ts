import { JsonReader, type JsonReaderOptions } from "@cell/contract/untrusted";
import { Buffer } from "node:buffer";

// Legitimate headers nest at most four levels deep; the margin is for additive schema growth.
export const maxJsonDepth = 8;

/** The names of a manifest entry, whatever its type. */
export const entryNames = ["type", "path", "size", "mtime", "mode", "sha256", "link"] as const;

/** A reader for UTF-8 bytes, which must stay as they are until it is done. */
export function jsonReader(
  json: Uint8Array,
  options: Omit<JsonReaderOptions, "depth" | "toText">,
): JsonReader {
  const bytes = Buffer.from(json.buffer, json.byteOffset, json.byteLength);
  return new JsonReader(json, {
    ...options,
    depth: maxJsonDepth,
    toText: (_json, start, end) => bytes.toString("utf8", start, end),
  });
}

/**
 * The value of a text the node stored, or undefined if it is not JSON. Only `names` stay property
 * names. Nothing limits the count of values, because the node checked them before it stored them.
 */
export function parseStoredJson(json: string, names: readonly string[] = []): unknown {
  const reader = jsonReader(Buffer.from(json), { mode: "build", values: Infinity, names });
  return reader.step(Infinity) === "refused" ? undefined : reader.value;
}
