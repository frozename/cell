import { deriveContentNamespace } from "@cell/executor";
import { expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { join } from "node:path";

import { ContentStoreRefusal } from "../src/content-refusal.js";
import { blob, bytes, contentFixture, refusal } from "./content-fixture.js";

const alpha = blob("alpha");
const bravo = blob("bravo");
const charlie = blob("charlie");

// Kills: FindMissing reporting a held digest as missing, a missing one as held, or repeating one.
test("FindMissing returns only the absent digests, deduplicated, in first-seen order", async () => {
  await using f = await contentFixture();
  await f.store.upload("client-a", "check", alpha, alpha.data);
  expect(f.store.findMissing("client-a", "check", [charlie, alpha, bravo, charlie])).toEqual([
    { sha256: charlie.sha256, size: charlie.size },
    { sha256: bravo.sha256, size: bravo.size },
  ]);
  await f.store.upload("client-a", "check", bravo, bravo.data);
  expect(f.store.findMissing("client-a", "check", [alpha, bravo])).toEqual([]);
});

// Kills: matching a stored digest without its size, which would let a wrong-length claim pass.
test("FindMissing treats a held digest with another size as missing", async () => {
  await using f = await contentFixture();
  await f.store.upload("client-a", "check", alpha, alpha.data);
  const claim = { sha256: alpha.sha256, size: alpha.size + 1 };
  expect(f.store.findMissing("client-a", "check", [claim])).toEqual([claim]);
  expect(f.store.pin("client-a", "check", [claim], { holder: "h", scope: "s" })).toEqual(new Set());
});

// Kills: accepting a digest in another algorithm, case or length instead of refusing it.
test("only lowercase SHA-256 hex digests are accepted", async () => {
  await using f = await contentFixture();
  for (const sha256 of [
    alpha.sha256.toUpperCase(),
    alpha.sha256.slice(2),
    `sha256:${alpha.sha256}`,
  ]) {
    expect(() => f.store.findMissing("client-a", "check", [{ sha256, size: 5 }])).toThrow(
      new ContentStoreRefusal("invalid-digest"),
    );
    const error = await refusal(
      f.store.upload("client-a", "check", { sha256, size: 5 }, alpha.data),
    );
    expect(error).toMatchObject({ code: "invalid-digest" });
  }
  expect(f.blobFiles()).toEqual([]);
});

// Kills: storing bytes without recomputing their digest, or checking the digest after writing them.
test("an upload whose bytes do not match its digest is refused and never stored", async () => {
  const writes: string[] = [];
  await using f = await contentFixture({
    write: (path): Promise<void> => {
      writes.push(path);
      return Promise.reject(new Error("no write expected"));
    },
  });
  const error = await refusal(
    f.store.upload("client-a", "check", { sha256: alpha.sha256, size: 5 }, bytes("alphb")),
  );
  expect(error).toBeInstanceOf(ContentStoreRefusal);
  expect(error).toMatchObject({ code: "digest-mismatch" });
  expect((error as Error).message).not.toContain(alpha.sha256);
  expect(writes).toEqual([]);
  expect(f.table("content_blobs")).toEqual([]);
  expect(f.table("content_unlinks")).toEqual([]);
  expect(f.store.findMissing("client-a", "check", [alpha])).toHaveLength(1);
});

// Kills: trusting the declared size, so a short or long payload is stored under the digest.
test("an upload whose length differs from its declared size is refused", async () => {
  await using f = await contentFixture();
  const error = await refusal(
    f.store.upload("client-a", "check", { sha256: alpha.sha256, size: 4 }, alpha.data),
  );
  expect(error).toMatchObject({ code: "size-mismatch" });
  expect(f.table("content_blobs")).toEqual([]);
});

// Kills: a second upload of a held digest writing a second copy instead of reporting it present.
test("uploading a held digest again stores nothing new", async () => {
  await using f = await contentFixture();
  expect(await f.store.upload("client-a", "check", alpha, alpha.data)).toBe("stored");
  expect(await f.store.upload("client-a", "check", alpha, alpha.data)).toBe("present");
  expect(f.blobFiles()).toHaveLength(1);
  expect(await f.store.read("client-a", "check", alpha.sha256)).toEqual(alpha.data);
});

// Kills: a store keyed by digest alone, where one client reads or plans with another's blob.
test("reading another client's digest is refused exactly like an absent one", async () => {
  await using f = await contentFixture();
  await f.store.upload("client-b", "check", alpha, alpha.data);
  const foreign = await refusal(f.store.read("client-a", "check", alpha.sha256));
  const absent = await refusal(f.store.read("client-a", "check", bravo.sha256));
  expect(foreign).toBeInstanceOf(ContentStoreRefusal);
  expect(foreign).toMatchObject({ code: "not-found" });
  expect([(foreign as Error).name, (foreign as Error).message]).toEqual([
    (absent as Error).name,
    (absent as Error).message,
  ]);
  const target = `${f.root}/materialized`;
  expect(
    await refusal(f.store.materialize("client-a", "check", alpha.sha256, target)),
  ).toMatchObject({ code: "not-found" });
  expect(f.store.pin("client-a", "check", [alpha], { holder: "h", scope: "s" })).toEqual(new Set());
});

// Kills: FindMissing consulting a shared index, which would tell one client what another holds.
test("FindMissing is no existence oracle for another client's blobs", async () => {
  await using f = await contentFixture();
  const before = f.store.findMissing("client-a", "check", [alpha, bravo]);
  await f.store.upload("client-b", "check", alpha, alpha.data);
  await f.store.upload("client-b", "build", bravo, bravo.data);
  await f.store.upload("client-a", "build", bravo, bravo.data);
  expect(f.store.findMissing("client-a", "check", [alpha, bravo])).toEqual(before);
  expect(before).toHaveLength(2);
  // The same digest uploaded by the probing client is a separate copy, not a shared one.
  expect(await f.store.upload("client-a", "check", alpha, alpha.data)).toBe("stored");
  expect(f.blobFiles()).toHaveLength(4);
});

// Kills: keying rows by the raw client name instead of the derived per-client, per-kind namespace.
test("every stored key is the derived namespace, never the client name", async () => {
  await using f = await contentFixture();
  await f.store.upload("client-a", "check", alpha, alpha.data);
  const namespace = deriveContentNamespace("client-a", "check");
  expect(f.table("content_blobs")).toMatchObject([{ namespace, sha256: alpha.sha256 }]);
  const files = f.blobFiles();
  expect(files).toHaveLength(1);
  expect(files[0]?.startsWith(`${namespace}/${alpha.sha256}.`)).toBe(true);
  expect(JSON.stringify(f.table("content_blobs"))).not.toContain("client-a");
});

// Kills: returning stored bytes without verifying them, so on-disk corruption reaches a workspace.
test("a blob whose stored bytes no longer match is dropped and refused", async () => {
  await using f = await contentFixture();
  await f.store.upload("client-a", "check", alpha, alpha.data);
  const store = await f.reopen({ read: () => Promise.resolve(bytes("alphb")) });
  expect(await refusal(store.read("client-a", "check", alpha.sha256))).toMatchObject({
    code: "corrupt",
  });
  expect(store.findMissing("client-a", "check", [alpha])).toHaveLength(1);
  await store.collect();
  expect(f.blobFiles()).toEqual([]);
});

// Kills: keeping a blob indexed after its file vanished, so every later plan omits it and every
// apply fails because the node can never supply it.
test("a stored blob whose file is gone is dropped, and the next plan asks for it again", async () => {
  await using f = await contentFixture();
  await f.store.upload("client-a", "check", alpha, alpha.data);
  rmSync(join(f.root, "blobs", deriveContentNamespace("client-a", "check")), {
    recursive: true,
    force: true,
  });
  const holder = { holder: "h", scope: "s" };
  expect(f.store.pin("client-a", "check", [alpha], holder)).toEqual(new Set([alpha.sha256]));
  expect(await refusal(f.store.read("client-a", "check", alpha.sha256))).toMatchObject({
    code: "corrupt",
  });
  f.store.release("client-a", "check", "h");
  expect(f.store.pin("client-a", "check", [alpha], holder)).toEqual(new Set());
  expect(f.store.findMissing("client-a", "check", [alpha])).toHaveLength(1);
  expect(await f.store.upload("client-a", "check", alpha, alpha.data)).toBe("stored");
  expect(await f.store.read("client-a", "check", alpha.sha256)).toEqual(alpha.data);
});

// Kills: letting an I/O error reading a blob propagate while the blob stays indexed as held.
test("a stored blob that cannot be read is dropped and refused", async () => {
  await using f = await contentFixture();
  await f.store.upload("client-a", "check", alpha, alpha.data);
  const store = await f.reopen({
    read: () => Promise.reject(Object.assign(new Error("EIO"), { code: "EIO" })),
  });
  expect(await refusal(store.read("client-a", "check", alpha.sha256))).toMatchObject({
    code: "corrupt",
  });
  expect(store.findMissing("client-a", "check", [alpha])).toHaveLength(1);
  await store.collect();
  expect(f.blobFiles()).toEqual([]);
});
