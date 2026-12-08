import { expect, test } from "bun:test";

import { readFixture, readFixtureBytes } from "./fixture.js";

const REQUIRED_FIELDS = ["id", "rc", "penumbra_verdict", "stream", "text", "v1_new"];
const FIXTURE_SHA256 = "9918db153f29c491045145af7cb6fc27c64c11a7c206f9d589859709fa905e3b";

async function rows(): Promise<Record<string, unknown>[]> {
  const fixture: unknown = await readFixture();
  const value = isRecord(fixture) ? fixture["rows"] : undefined;
  if (!Array.isArray(value) || !value.every(isRecord)) {
    throw new Error("sandbox v1 exit table rows must be objects");
  }
  return value;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// Kills: removing or adding an exit-table fixture row without updating the v1 contract table.
test("contains 57 exit-table rows", async () => {
  expect(await rows()).toHaveLength(57);
});

// Kills: removing a required field from an exit-table row.
test("every exit-table row has the required fields", async () => {
  for (const row of await rows()) {
    for (const field of REQUIRED_FIELDS) {
      expect(row).toHaveProperty(field);
    }
  }
});

// Kills: assigning the same exit-table identifier to multiple rows.
test("exit-table row ids are unique", async () => {
  const values = (await rows()).map((row) => row["id"]);
  expect(new Set(values).size).toBe(values.length);
});

// Kills: changing the count of v1 additions in the exit table.
test("marks exactly eight rows as new in v1", async () => {
  expect((await rows()).filter((row) => row["v1_new"] === true)).toHaveLength(8);
});

// The contract requires markers at column 0 of a stderr line, not at the start of the output:
// a client may print other lines (for example Bun output) before the marker line.
function hasLineStartingWith(text: unknown, marker: string): boolean {
  return typeof text === "string" && text.split("\n").some((line) => line.startsWith(marker));
}

// Kills: changing a v1 marker prefix, its exit code, its output stream, or indenting the marker.
test("v1 marker rows carry the expected marker at column 0 of a stderr line", async () => {
  const markerRows = (await rows()).filter((row) => row["v1_new"] === true);
  for (const row of markerRows) {
    const text = row["text"];
    const validDefer = row["rc"] === 75 && hasLineStartingWith(text, "llamactl sandbox: DEFER ");
    const validTimeout = row["rc"] === 124 && hasLineStartingWith(text, "sandbox-exec: ");
    expect(validDefer || validTimeout).toBe(true);
    expect(row["stream"]).toBe("stderr");
  }
});

// Kills: changing any byte in the vendored fixture without updating its pinned source digest.
test("matches the source fixture SHA-256", async () => {
  const digest = await crypto.subtle.digest("SHA-256", await readFixtureBytes());
  const actual = Array.from(new Uint8Array(digest), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
  expect(actual).toBe(FIXTURE_SHA256);
});
