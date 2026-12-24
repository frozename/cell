import { deriveContentNamespace, derivePrepareNamespace } from "@cell/executor";
import { expect, test } from "bun:test";

const golden = "653b01986851730e6296330497f4f26240707f94efb81ead9689f52b105b76f4";

// Kills: a wrong domain separator, field order or missing length prefix in the content namespace.
test("content namespace matches the length-prefixed golden vector", () => {
  expect(deriveContentNamespace("client-a", "check")).toBe(golden);
});

// Kills: reusing the prepare namespace, which would let a content key name a dependency cache entry.
test("content namespace is separated from the prepare namespace", () => {
  expect(deriveContentNamespace("client-a", "check")).not.toBe(
    derivePrepareNamespace("client-a", "check"),
  );
});

// Kills: dropping the client or the kind from the derivation, which would share blobs across them.
test("content namespace isolates clients and kinds", () => {
  const reference = deriveContentNamespace("client-a", "check");
  expect(reference).toMatch(/^[0-9a-f]{64}$/);
  expect(deriveContentNamespace("client-b", "check")).not.toBe(reference);
  expect(deriveContentNamespace("client-a", "build")).not.toBe(reference);
});
