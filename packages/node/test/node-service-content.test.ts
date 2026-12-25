import type { ManifestEntry } from "@cell/contract";
import type { ContentBlob } from "@cell/executor";

import { SyncPlanResponseSchema } from "@cell/contract";
import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { rmSync } from "node:fs";
import { join } from "node:path";

import type { ClientContentStore } from "../src/content-store.js";

import { createNodeService, type NodeService } from "../src/index.js";
import { blob, contentFixture } from "./content-fixture.js";
import { acquireInput, data } from "./control-fixtures.js";
import { temporaryDatabase } from "./fixtures.js";
import { configure, exchange, lease, type ServiceConfig } from "./node-service-fixture.js";

const manifest: ManifestEntry[] = [
  {
    path: "source",
    type: "file",
    size: 1,
    mtime: 0,
    mode: 0o644,
    sha256: createHash("sha256").update("A").digest("hex"),
  },
];

function singleFileArchive(): Uint8Array {
  const archive = new Uint8Array(2048);
  const encode = new TextEncoder();
  archive.set(encode.encode("source"), 0);
  archive.set(encode.encode("0000644\0"), 100);
  archive.set(encode.encode("00000000001\0"), 124);
  archive.set(encode.encode("00000000000\0"), 136);
  archive.fill(32, 148, 156);
  archive.set(encode.encode("0"), 156);
  archive.set(encode.encode("ustar\0" + "00"), 257);
  const checksum = archive.subarray(0, 512).reduce((sum, byte) => sum + byte, 0);
  archive.set(encode.encode(checksum.toString(8).padStart(6, "0") + "\0 "), 148);
  archive[512] = 65;
  return archive;
}

type Service = ServiceConfig & { service: NodeService; [Symbol.asyncDispose](): Promise<void> };

async function service(
  contentStore?: ClientContentStore,
  extra: { readonly contentCollectIntervalS?: number } = {},
): Promise<Service> {
  const db = temporaryDatabase();
  try {
    const config = configure(db.path);
    const node = await createNodeService({
      ...config.deps,
      ...extra,
      ...(contentStore === undefined ? {} : { contentStore }),
    });
    return {
      ...config,
      service: node,
      async [Symbol.asyncDispose](): Promise<void> {
        await node.close();
        db[Symbol.dispose]();
      },
    };
  } catch (error) {
    db[Symbol.dispose]();
    throw error;
  }
}

/** One lease's plan and apply of the manifest, uploading exactly what the plan asks for. */
async function sync(f: Service, client: string): Promise<{ leaseId: string; need: string[] }> {
  const grant = await lease(f.service, f, { ...acquireInput, client });
  const planned = await exchange(f.service, grant, "sync-plan", { manifest }, undefined, client);
  expect(planned).toMatchObject({ sshExit: 0, stderr: "" });
  const { planId, need } = SyncPlanResponseSchema.parse(JSON.parse(planned.stdout.toString()));
  const body = need.length === 0 ? new Uint8Array(1024) : singleFileArchive();
  const applied = await exchange(
    f.service,
    grant,
    "sync-apply",
    { planId, bytes: body.length },
    body,
    client,
  );
  expect(applied).toMatchObject({ sshExit: 0, stderr: "" });
  return { leaseId: grant.leaseId, need };
}

async function release(f: Service, leaseId: string): Promise<void> {
  data(await f.service.control.release(f.base.auth({ leaseId })));
}

// Kills: the node never consulting the client's store, or supplying a file without installing it.
test("a later lease of the same client uploads only what its store lacks", async () => {
  await using content = await contentFixture();
  await using f = await service(content.store);
  const first = await sync(f, "client");
  expect(first.need).toEqual(["source"]);
  await release(f, first.leaseId);
  const second = await sync(f, "client");
  expect(second.need).toEqual([]);
  expect(f.controls.installed).toMatchObject([
    { path: "source", data: Uint8Array.of(65) },
    { path: "source", data: Uint8Array.of(65) },
  ]);
});

// Kills: a snapshot without the placement counts on a node that opted in, counts that ignore an
// apply, or the section appearing on a node that did not opt in.
test("the snapshot counts how supplied files were placed only when the store places by reflink", async () => {
  await using content = await contentFixture({}, { reflink: true });
  await using f = await service(content.store);
  expect(f.service.snapshot().content).toEqual({ reflinked: 0, copied: 0 });
  const first = await sync(f, "client");
  await release(f, first.leaseId);
  // An upload is not offered a store file, so it is not counted.
  expect(f.service.snapshot().content).toEqual({ reflinked: 0, copied: 0 });
  expect((await sync(f, "client")).need).toEqual([]);
  // The test backend installs from the bytes: the offered file is counted as copied.
  expect(f.service.snapshot().content).toEqual({ reflinked: 0, copied: 1 });
  await using plain = await contentFixture();
  await using g = await service(plain.store);
  expect("content" in g.service.snapshot()).toBe(false);
  await using none = await service();
  expect("content" in none.service.snapshot()).toBe(false);
});

// Kills: a node-wide store, where one client's upload spares another client the transfer.
test("another client's upload never shortens a client's plan", async () => {
  await using content = await contentFixture();
  await using f = await service(content.store);
  const first = await sync(f, "client");
  await release(f, first.leaseId);
  const other = await sync(f, "other");
  expect(other.need).toEqual(["source"]);
});

// Kills: the content path engaging without the opt-in, changing the default transfer.
test("without a content store every lease uploads the full plan", async () => {
  await using f = await service();
  const first = await sync(f, "client");
  await release(f, first.leaseId);
  expect((await sync(f, "client")).need).toEqual(["source"]);
});

// Kills: a released lease keeping its workspace holds, so its blobs are never collectable.
test("a live lease keeps its blobs and its release lets collection take them", async () => {
  await using content = await contentFixture();
  await using f = await service(content.store);
  const first = await sync(f, "client");
  expect(await content.store.collect()).toEqual({ removed: 0, bytes: 0 });
  await release(f, first.leaseId);
  expect(await content.store.collect()).toEqual({ removed: 1, bytes: 1 });
});

// Kills: a blob indexed after its file vanished being planned as held forever, so every apply of
// a manifest containing it fails and the client is never asked for the bytes again.
test("a vanished stored blob costs one apply, and the next plan asks for the file", async () => {
  await using content = await contentFixture();
  await using f = await service(content.store);
  const first = await sync(f, "client");
  await release(f, first.leaseId);
  rmSync(join(content.root, "blobs"), { recursive: true, force: true });
  const grant = await lease(f.service, f, { ...acquireInput, client: "client" });
  const plan = async (): Promise<{ planId: string; need: string[] }> => {
    const planned = await exchange(
      f.service,
      grant,
      "sync-plan",
      { manifest },
      undefined,
      "client",
    );
    return SyncPlanResponseSchema.parse(JSON.parse(planned.stdout.toString()));
  };
  const apply = (planId: string, body: Uint8Array): ReturnType<typeof exchange> =>
    exchange(f.service, grant, "sync-apply", { planId, bytes: body.length }, body, "client");
  const stale = await plan();
  expect(stale.need).toEqual([]);
  expect((await apply(stale.planId, new Uint8Array(1024))).sshExit).not.toBe(0);
  const fresh = await plan();
  expect(fresh.need).toEqual(["source"]);
  expect(await apply(fresh.planId, singleFileArchive())).toMatchObject({ sshExit: 0, stderr: "" });
});

// A 1 s schedule gets a deadline many times its interval, so a slow runner does not miss it.
async function collected(store: ClientContentStore, wanted: ContentBlob): Promise<boolean> {
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    if (store.findMissing("client", "check", [wanted]).length > 0) return true;
    await Bun.sleep(50);
  }
  return false;
}

// Kills: the opt-in schedule never collecting, or collecting a blob a live holder references.
test(
  "the opt-in schedule collects unreferenced blobs and keeps held ones",
  async () => {
    await using content = await contentFixture();
    await using f = await service(content.store, { contentCollectIntervalS: 1 });
    const loose = blob("loose");
    const held = blob("held");
    await content.store.upload("client", "check", loose, loose.data);
    await content.store.upload("client", "check", held, held.data, {
      holder: "keeper",
      scope: "lease",
    });
    expect(f.service).toBeDefined();
    expect(await collected(content.store, loose)).toBe(true);
    expect(content.store.findMissing("client", "check", [held])).toEqual([]);
  },
  { timeout: 20_000 },
);

// Kills: the node collecting on its own without the opt-in.
test(
  "without the opt-in the node never collects",
  async () => {
    await using content = await contentFixture();
    await using f = await service(content.store);
    const loose = blob("loose");
    await content.store.upload("client", "check", loose, loose.data);
    await Bun.sleep(1500);
    expect(f.service).toBeDefined();
    expect(content.store.findMissing("client", "check", [loose])).toEqual([]);
  },
  { timeout: 10_000 },
);

// The error a node with a zero collection interval fails construction with, if it does.
async function zeroInterval(contentStore?: ClientContentStore): Promise<unknown> {
  try {
    const f = await service(contentStore, { contentCollectIntervalS: 0 });
    await f[Symbol.asyncDispose]();
  } catch (error) {
    return error;
  }
  return undefined;
}

// Kills: validating the collection interval of a node with no content store, so a setting that
// node never uses fails its construction; or no longer validating it for a node with a store.
test("a collection interval is validated only for a node with a content store", async () => {
  await using content = await contentFixture();
  expect(await zeroInterval(content.store)).toMatchObject({
    message: "Content collection interval seconds must be a positive safe integer",
  });
  expect(await zeroInterval()).toBeUndefined();
});
