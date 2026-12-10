import { derivePrepareNamespace } from "@cell/executor";
import { expect, test } from "bun:test";
import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";

const domain = "cell.prepare.namespace.v1\0";
const golden = "fd3eb7d075123ddd52a0d95298d9a61b739bc3a680c31f5506f98085d6ced5a7";

// Kills: wrong domain separator, field order, or missing length prefix.
test("prepare namespace matches the length-prefixed golden vector", () => {
  const encoded = Buffer.concat([
    Buffer.from(domain),
    Buffer.from([0, 0, 0, 0, 0, 0, 0, 8]),
    Buffer.from("client-a"),
    Buffer.from([0, 0, 0, 0, 0, 0, 0, 5]),
    Buffer.from("check"),
  ]);
  expect(createHash("sha256").update(encoded).digest("hex")).toBe(golden);
  expect(derivePrepareNamespace("client-a", "check")).toBe(golden);
});

// Kills: concatenation without length prefixes, where ("ab","c") and ("a","bc") would collide.
test("prepare namespace is not an unprefixed concatenation", () => {
  const unprefixed = createHash("sha256")
    .update(domain + "client-a" + "check")
    .digest("hex");
  expect(derivePrepareNamespace("client-a", "check")).not.toBe(unprefixed);
});

// Kills: dropping kind or client from the derivation.
test("prepare namespace isolates clients and kinds", () => {
  const reference = derivePrepareNamespace("client-a", "check");
  expect(reference).toMatch(/^[0-9a-f]{64}$/);
  expect(derivePrepareNamespace("client-b", "check")).not.toBe(reference);
  expect(derivePrepareNamespace("client-a", "build")).not.toBe(reference);
});

// Kills: encoding a UTF-16 code-unit count instead of the UTF-8 byte length.
test("prepare namespace prefixes the UTF-8 byte length of the client", () => {
  const encoded = Buffer.concat([
    Buffer.from(domain),
    Buffer.from([0, 0, 0, 0, 0, 0, 0, 2, 0xc3, 0xa9]),
    Buffer.from([0, 0, 0, 0, 0, 0, 0, 5]),
    Buffer.from("check"),
  ]);
  expect(derivePrepareNamespace("é", "check")).toBe(
    createHash("sha256").update(encoded).digest("hex"),
  );
});
