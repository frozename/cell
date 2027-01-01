import { expect, test } from "bun:test";

import { paddingTail, Sha256 } from "../src/untrusted/sha256.js";

async function reference(bytes: Uint8Array): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new Uint8Array(bytes)));
  return Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function sample(length: number): Uint8Array {
  return Uint8Array.from({ length }, (_, index) => (index * 131 + 17) % 256);
}

// Kills: a wrong round constant, rotation, length encoding or padding boundary at 55, 56, 63 or 64 bytes.
test("matches the platform SHA-256 across every padding boundary", async () => {
  for (const length of [0, 1, 3, 55, 56, 57, 63, 64, 65, 119, 120, 127, 128, 1000, 4097]) {
    const bytes = sample(length);
    const hash = new Sha256();
    hash.update(bytes);
    expect({ length, digest: hash.digest() }).toEqual({ length, digest: await reference(bytes) });
  }
});

// Kills: losing or repeating the bytes buffered between updates that end inside a 64-byte block.
test("gives the same digest however the input is split into updates", async () => {
  const bytes = sample(777);
  const expected = await reference(bytes);
  for (const step of [1, 7, 63, 64, 65, 500]) {
    const hash = new Sha256();
    for (let offset = 0; offset < bytes.length; offset += step)
      hash.update(bytes.subarray(offset, offset + step));
    expect({ step, digest: hash.digest() }).toEqual({ step, digest: expected });
  }
});

// Kills: a digest that ignores the known answer for "abc" because the reference shares a bug.
test("gives the published digest of abc", () => {
  const hash = new Sha256();
  hash.update(new TextEncoder().encode("abc"));
  expect(hash.digest()).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
});

// Kills: dropping or miscomputing the high word of the bit length, which only inputs of 512 MiB
// or more reach, so the tail is checked directly instead of hashing that much.
test("encodes the 64-bit bit length across both words of the padding tail", () => {
  const words = (tail: Uint8Array): number[] => {
    const view = new DataView(tail.buffer);
    return [view.getUint32(tail.length - 8), view.getUint32(tail.length - 4)];
  };
  expect({
    small: words(paddingTail(3, 3)),
    low: words(paddingTail(0, 2 ** 29 - 1)),
    high: words(paddingTail(0, 2 ** 29)),
    both: words(paddingTail(5, 3 * 2 ** 29 + 5)),
    lead: paddingTail(5, 5)[0],
    lengths: [paddingTail(55, 55).length, paddingTail(56, 56).length],
  }).toEqual({
    small: [0, 24],
    low: [0, 0xffff_fff8],
    high: [1, 0],
    both: [3, 40],
    lead: 0x80,
    lengths: [9, 72],
  });
});
