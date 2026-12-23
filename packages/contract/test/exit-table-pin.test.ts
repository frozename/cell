import { expect, test } from "bun:test";

import { readFixtureBytes, readFixturePin } from "./fixture.js";

// The exact line `shasum -a 256 exit-table.json` prints, which `shasum -a 256 -c` reads back.
async function shasumLine(bytes: Uint8Array<ArrayBuffer>): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  const hex = Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0"));
  return `${hex.join("")}  exit-table.json\n`;
}

function flipLowBit(bytes: Uint8Array<ArrayBuffer>, index: number): Uint8Array<ArrayBuffer> {
  const copy = Uint8Array.from(bytes);
  copy[index] = (copy[index] ?? 0) ^ 0x01;
  return copy;
}

// Kills: changing any byte of exit-table.json without refreshing exit-table.json.sha256, or
// writing the pin in a form `shasum -a 256 -c` cannot read.
test("exit-table.json matches its sha256 pin", async () => {
  const fixture = new Uint8Array(await readFixtureBytes());
  expect(await shasumLine(fixture)).toBe(await readFixturePin());
});

// Kills: the pin check hashing a normalised form of the fixture (trimmed, re-serialised JSON)
// instead of its raw bytes, which would let whitespace-only edits through.
test("a one-byte change to exit-table.json changes its pin line", async () => {
  const fixture = new Uint8Array(await readFixtureBytes());
  const pinned = await shasumLine(fixture);
  const last = fixture.length - 1;
  const variants: Record<string, Uint8Array<ArrayBuffer>> = {
    "first byte flipped": flipLowBit(fixture, 0),
    "middle byte flipped": flipLowBit(fixture, Math.floor(fixture.length / 2)),
    "last byte flipped": flipLowBit(fixture, last),
    "space appended": Uint8Array.from([...fixture, 0x20]),
    "final newline dropped": fixture.slice(0, last),
  };
  for (const [variant, bytes] of Object.entries(variants)) {
    expect({ variant, matches: (await shasumLine(bytes)) === pinned }).toEqual({
      variant,
      matches: false,
    });
  }
});
