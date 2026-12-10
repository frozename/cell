import { CacheKeySchema } from "@cell/contract";
import { type CacheKeyInputs, deriveCacheKey, registryIdentity } from "@cell/executor";
import { expect, test } from "bun:test";

import { bytes, digest } from "./fixture.js";

const keyInputs: CacheKeyInputs = {
  lockfileBytes: Uint8Array.of(0, 255, 10),
  bun: "1.4.3",
  imageDigest: "sha256:" + "a".repeat(64),
  os: "linux",
  arch: "amd64",
  kind: "check",
  registryIdentity: "registry",
};

// Kills: wrong domain, field order, width, endian, or text encoding of raw lockfile bytes.
test("the cache key matches the raw-byte golden vector", () => {
  const key = deriveCacheKey(keyInputs);
  expect(CacheKeySchema.safeParse(key).success).toBe(true);
  expect(key).toBe("cbbd533a8bc0ec89caf3f13228eeb43ca52acf4b66d3cadf38b685cfb43db3db");
  expect(
    deriveCacheKey({ ...keyInputs, lockfileBytes: bytes(digest(keyInputs.lockfileBytes)) }),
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
];

// Kills: dropping any of the seven key inputs, including sandbox OS and lease kind.
test.each(flips)("changing any key input changes the cache key", (input) => {
  expect(deriveCacheKey(input)).not.toBe(deriveCacheKey(keyInputs));
});

// Kills: replacing length prefixes with concatenation.
test("moving bytes across a field boundary cannot collide", () => {
  expect(deriveCacheKey({ ...keyInputs, lockfileBytes: bytes("ab"), bun: "c" })).not.toBe(
    deriveCacheKey({ ...keyInputs, lockfileBytes: bytes("a"), bun: "bc" }),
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
