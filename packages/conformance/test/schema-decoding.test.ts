import { decodeWireJson } from "@cell/sdk";
import { expect, test } from "bun:test";

import { schemaCorpus } from "../src/schema-corpus.js";

/** Whether the text is JSON that writes nothing which JSON.parse then drops, as a repeated name. */
function whole(text: string): boolean {
  try {
    return JSON.stringify(JSON.parse(text)) === text.trim();
  } catch {
    return false;
  }
}

// Kills: a wire decoder that changes a value, a name or the order of names of a corpus text, or
// that accepts a repeated name at any depth or refuses a text without one.
test("each corpus text decodes to what JSON.parse gives, unless it repeats a name", () => {
  let refused = 0;
  for (const { kind, name, text } of schemaCorpus()) {
    if (whole(text)) {
      expect(JSON.stringify(decodeWireJson(text)), `${kind} ${name}`).toBe(text.trim());
      continue;
    }
    expect(() => decodeWireJson(text), `${kind} ${name}`).toThrow(TypeError);
    refused++;
  }
  expect(refused).toBeGreaterThan(100);
});
