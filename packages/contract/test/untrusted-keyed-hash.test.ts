import { expect, test } from "bun:test";

import { chunkUnits, keyedHash, TextHash } from "../src/untrusted/keyed-hash.js";

// The hsiphash_1u32 family of the Linux self-test for 32-bit hosts: the hash of the bytes
// 0, 1, 2, ... for every even length from 0 to 62.
const vectors = [
  0x5814c896, 0xbc4b0e30, 0x7e059ea6, 0xa0080b65, 0x577999b1, 0xe4fa32cf, 0x6b28096c, 0x16658a7c,
  0x8b31d501, 0x06712339, 0x911bb605, 0xf826ef7b, 0x57150ad7, 0x1ec47442, 0x0a4100d0, 0x2331b6a3,
  0xbc6dda8d, 0xb0652033, 0x7c46fb7f, 0xf142997a, 0x05327eb2, 0xf9e5e7c0, 0x11795ab1, 0x9f5fff91,
  0x007783eb, 0xab639262, 0xc368dda6, 0xfa13d379, 0x53ecd77e, 0x33dbb66a, 0x88b4c4cc, 0x74c1ebf8,
];

function counting(bytes: number): string {
  return Array.from({ length: bytes / 2 }, (_, unit) =>
    String.fromCharCode(2 * unit + 256 * (2 * unit + 1)),
  ).join("");
}

// Kills: any change to a rotation, a constant, the round counts, the length word or the unit order.
test("the hash gives the published vectors", () => {
  const hash = new TextHash(0x03020100, 0x07060504);
  expect(vectors.map((_, half) => hash.of(counting(2 * half)) >>> 0)).toEqual(vectors);
});

// Kills: losing or repeating units where a long text passes from one chunk to the next, or state left by an earlier text.
test("a text fed in parts has the hash of the whole", () => {
  const hash = new TextHash(1, 2);
  const units = Uint16Array.from(
    { length: 3 * chunkUnits + 1 },
    (_, index) => (index * 7919) % 65536,
  );
  for (const length of [0, 1, 2, chunkUnits - 1, chunkUnits, chunkUnits + 1, units.length]) {
    const text = Array.from(units.subarray(0, length), (unit) => String.fromCharCode(unit)).join(
      "",
    );
    hash.begin();
    hash.add(units, 0);
    for (let start = 0; start + 2 <= length; start += 2) hash.add(units.subarray(start), 2);
    const whole = hash.end(units.subarray(length - (length % 2)), length % 2);
    expect(hash.of(text)).toBe(whole);
    expect(hash.of(`${text}x`)).not.toBe(whole);
  }
});

// Kills: leaving either half of the secret out of the hash.
test("every part of the key changes the hash", () => {
  const hashes = [
    new TextHash(0, 0),
    new TextHash(1, 0),
    new TextHash(0, 1),
    new TextHash(1 << 31, 0),
  ];
  expect(new Set(hashes.map((hash) => hash.of("package.json"))).size).toBe(4);
});

async function childHashes(file: string): Promise<number[]> {
  const child = Bun.spawn([Bun.argv[0] ?? "", `${import.meta.dir}/${file}`], {
    stdout: "ignore",
    stderr: "pipe",
  });
  const [code, hashes] = await Promise.all([child.exited, new Response(child.stderr).text()]);
  expect(code, hashes).toBe(0);
  return hashes.trim().split(" ").map(Number);
}

// Kills: a secret that is a constant or is derived from something that stays the same between runs.
test("each process hashes the same text differently", async () => {
  const first = await childHashes("untrusted-hash-child.ts");
  const second = await childHashes("untrusted-hash-child.ts");
  expect(first).toHaveLength(3);
  for (const [index, hash] of first.entries()) expect(hash).not.toBe(second[index] ?? NaN);
  expect(keyedHash("a")).toBe(keyedHash("a"));
});

// Kills: a secret of which only a part comes from the random source.
test("the whole key of a process comes from its random source", async () => {
  const hash = new TextHash(0x01234567, 0x89abcdef | 0);
  expect(await childHashes("untrusted-fixed-hash-child.ts")).toEqual([hash.of("package.json")]);
});
