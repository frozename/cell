import { CacheKeySchema } from "@cell/contract";
import { registryIdentity } from "@cell/executor";
import { expect, spyOn, test } from "bun:test";
import { Buffer } from "node:buffer";
import { Hash } from "node:crypto";

import type { CacheKeyInputs } from "#prepare-cache-key";

import { bytes, digest } from "./fixture.js";
import { computePatchSetDigest, deriveCacheKey } from "./paced.js";

const emptyPatchDigest = "af5570f5a1810b7af78caf4bc70a660f0df51e42baf91d4de5b2328de0e83dfc";

const keyInputs: CacheKeyInputs = {
  lockfileBytes: Uint8Array.of(0, 255, 10),
  bun: "1.4.3",
  imageDigest: "sha256:" + "a".repeat(64),
  os: "linux",
  arch: "amd64",
  kind: "check",
  registryIdentity: "registry",
  patchSetDigest: Buffer.from(emptyPatchDigest, "hex"),
};

// Kills: wrong domain, field order, width, endian, or text encoding of raw lockfile bytes.
test("the cache key matches the raw-byte golden vector", async () => {
  const key = await deriveCacheKey(keyInputs);
  expect(CacheKeySchema.safeParse(key).success).toBe(true);
  expect(key).toBe("047ea3f0604184831e32dc8d3624e6075d7a61e0ea5419d924399888b8af778c");
  expect(
    await deriveCacheKey({ ...keyInputs, lockfileBytes: bytes(digest(keyInputs.lockfileBytes)) }),
  ).not.toBe(key);
});

const flips: CacheKeyInputs[] = [
  { ...keyInputs, lockfileBytes: Uint8Array.of(0, 254, 10) },
  { ...keyInputs, bun: "1.4.4" },
  { ...keyInputs, imageDigest: "sha256:" + "b".repeat(64) },
  { ...keyInputs, os: "darwin" },
  { ...keyInputs, arch: "arm64" },
  { ...keyInputs, kind: "build" },
  { ...keyInputs, registryIdentity: "replacement" },
  { ...keyInputs, patchSetDigest: new Uint8Array(32) },
];

// Kills: dropping any of the eight key inputs, including sandbox OS, lease kind or patches.
test.each(flips)("changing any key input changes the cache key", async (input) => {
  expect(await deriveCacheKey(input)).not.toBe(await deriveCacheKey(keyInputs));
});

// Kills: hashing no bytes, a text count, or a hex encoding instead of eight zero bytes.
test("the empty patch set has the fixed 32-byte digest", async () => {
  const digest = await computePatchSetDigest([]);
  expect(digest).toHaveLength(32);
  expect(Buffer.from(digest).toString("hex")).toBe(emptyPatchDigest);
});

// Kills: sorting UTF-16 code units, counting characters, or encoding file hashes as text.
test("the patch-set digest matches a UTF-8 byte-order golden vector", async () => {
  const first = { key: "\uE000", path: "patches/café.patch", bytes: Uint8Array.of(0, 255) };
  const second = { key: "\u{10000}", path: "other.patch", bytes: Uint8Array.of(10) };
  for (const entries of [
    [first, second],
    [second, first],
  ]) {
    expect(Buffer.from(await computePatchSetDigest(entries)).toString("hex")).toBe(
      "b8669fd607e442e1ee2422bd6151b1a26f8ee89b25b73fe47f2f464c5ff1c4db",
    );
  }
});

const sharedPatch = { path: "patches/gear.patch", bytes: bytes("shared patch\n") };
const sharedEntries = [
  { key: "gear@2.0.0", ...sharedPatch },
  { key: "@demo/paint@1.2.3", path: "patches/café.patch", bytes: bytes("other patch\n") },
  { key: "gear@1.0.0", ...sharedPatch },
  { key: "gear@10.0.0", ...sharedPatch },
];

// Kills: dropping repeated files from the encoding, or pairing a key with another file's digest.
test("entries that share a patch file keep the fixed digest and cache key", async () => {
  const patchSetDigest = await computePatchSetDigest(sharedEntries);
  expect(Buffer.from(patchSetDigest).toString("hex")).toBe(
    "5a79a13f4a980b188aa9ba1a8661406399c08a337eed7128d73e74d1a3653054",
  );
  expect(await deriveCacheKey({ ...keyInputs, patchSetDigest })).toBe(
    "add70f80b0638da4a887cf2d2cb38f72a3d6d2e2c74593b4777b44bc35324dca",
  );
});

// Kills: hashing a patch file again for every entry that names it.
test("each distinct patch file is hashed once however many entries name it", async () => {
  const files = [sharedPatch, { path: "patches/other.patch", bytes: bytes("other patch\n") }];
  const entries = Array.from({ length: 64 }, (_, index) =>
    files.map((file) => ({ key: `gear@${String(index)}.0.0`, ...file })),
  ).flat();
  const update = spyOn(Hash.prototype, "update");
  try {
    await computePatchSetDigest(entries);
    for (const file of files) {
      const content = Buffer.from(file.bytes);
      const hashed = update.mock.calls.filter(
        ([data]) => data instanceof Uint8Array && content.equals(data),
      );
      expect(hashed).toHaveLength(1);
    }
  } finally {
    update.mockRestore();
  }
});

// Kills: leaving the key, path, or raw file content out of the patch-set digest.
test("every patch entry field contributes to its digest", async () => {
  const entry = { key: "gear@1.2.3", path: "gear.patch", bytes: bytes("old") };
  const baseline = await computePatchSetDigest([entry]);
  for (const changed of [
    { ...entry, key: "gear@1.2.4" },
    { ...entry, path: "other.patch" },
    { ...entry, bytes: bytes("new") },
  ]) {
    expect(await computePatchSetDigest([changed])).not.toEqual(baseline);
  }
});

// Kills: replacing length prefixes with concatenation.
test("moving bytes across a field boundary cannot collide", async () => {
  expect(await deriveCacheKey({ ...keyInputs, lockfileBytes: bytes("ab"), bun: "c" })).not.toBe(
    await deriveCacheKey({ ...keyInputs, lockfileBytes: bytes("a"), bun: "bc" }),
  );
});

const registry = {
  default: "HTTPS://REGISTRY.EXAMPLE.ORG/",
  scopes: { "@beta": "https://beta.example.org/Path", "@alpha": "https://alpha.example.org" },
  auth: { "https://beta.example.org": "first", "https://alpha.example.org": undefined },
};

// Kills: hashing insertion order, raw URLs, or credential values.
test("registry identity normalizes and sorts URLs, scopes and auth without including tokens", () => {
  const identity = registryIdentity(registry);
  expect(identity).toBe(
    digest(
      bytes(
        '{"v":1,"default":"https://registry.example.org/","scopes":[["@alpha","https://alpha.example.org/"],["@beta","https://beta.example.org/Path/"]],"auth":[["https://alpha.example.org","none"],["https://beta.example.org","token"]]}',
      ),
    ),
  );
  expect(
    registryIdentity({
      default: "https://registry.example.org",
      scopes: { "@alpha": "HTTPS://ALPHA.EXAMPLE.ORG/", "@beta": "https://beta.example.org/Path/" },
      auth: { "https://ALPHA.example.org/": undefined, "HTTPS://BETA.EXAMPLE.ORG": "second" },
    }),
  ).toBe(identity);
});

// Kills: ignoring configured default or scoped URLs, or auth mode.
test("registry identity changes when a registry URL or auth mode changes", () => {
  const identity = registryIdentity(registry);
  expect(registryIdentity({ ...registry, default: "https://different.example.org" })).not.toBe(
    identity,
  );
  expect(
    registryIdentity({
      ...registry,
      scopes: { ...registry.scopes, "@beta": "https://beta.example.org/Other" },
    }),
  ).not.toBe(identity);
  expect(
    registryIdentity({
      ...registry,
      auth: { ...registry.auth, "https://beta.example.org": undefined },
    }),
  ).not.toBe(identity);
});

// Kills: hashing an empty token as token authentication rather than no authentication.
test("an empty registry token has the same identity as an undefined token", () => {
  expect(
    registryIdentity({ ...registry, auth: { ...registry.auth, "https://alpha.example.org": "" } }),
  ).toBe(registryIdentity(registry));
});

// Kills: hashing duplicate origins or letting an empty alias override a token.
test("auth aliases collapse by origin and retain token mode independent of order", () => {
  const auth = {
    "https://ALPHA.example.org/alias": "",
    "https://BETA.example.org:443/alias": "second",
    "https://Beta.example.org/path": undefined,
  };
  const expected = registryIdentity(registry);
  expect(registryIdentity({ ...registry, auth: { ...registry.auth, ...auth } })).toBe(expected);
  expect(registryIdentity({ ...registry, auth: { ...auth, ...registry.auth } })).toBe(expected);
});
