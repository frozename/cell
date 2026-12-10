import { expect, test } from "bun:test";

import { createAdmissionWithStore } from "../src/admission-service.js";
import { createAdmission } from "../src/index.js";
import { LeaseStore } from "../src/lease-store.js";
import { deriveWorkspaceKey } from "../src/workspace-key.js";
import { options, request, selectedClass } from "./admission-fixtures.js";
import { clock, grant, limits, temporaryDatabase } from "./fixtures.js";

// Kills: starting another store (and resetting busy activity), using another clock or database,
// or getting the persisted tag, workspace key or limits from anything but the admitted grant.
test("internal admission uses the caller's already-running store", async () => {
  using database = temporaryDatabase();
  const store = new LeaseStore(database.path, clock);
  try {
    expect(store.acquire({ ...grant, pool: "other" }, limits).granted).toBe(true);
    expect(store.beginActivity(grant.id, grant.client).changed).toBe(true);
    const admission = createAdmissionWithStore(
      {
        ...options(),
        databasePath: database.path,
        epochSeconds: () => 99,
        pool: grant.pool,
        selectSlot: () => "admission-slot",
      },
      store,
    );
    expect(store.finishActivity(grant.id, grant.client, true).changed).toBe(true);
    const repoKey = "build-source";
    const result = await admission.acquire({
      ...request,
      tag: "Build from source",
      requirements: { repoKey },
      waitMs: 0,
    });
    expect(result).toMatchObject({ kind: "granted", lease: { createdAtS: 100 } });
    if (!("kind" in result) || result.kind !== "granted")
      throw new Error("Expected admission grant");
    expect(result.lease.grant).toEqual({
      tag: "Build from source",
      workspaceKey: deriveWorkspaceKey(request.client, request.kind, repoKey, result.lease.id),
      limits: selectedClass.limits,
    });
    expect(store.list(request.client).leases).toEqual([result.lease]);
  } finally {
    store.close();
  }
});

// Kills: deriving a shared key for repo-less requests or not persisting the public path's grant.
test("public admission persists repo-less grants under the generated lease identity", async () => {
  using database = temporaryDatabase();
  const admission = createAdmission({
    ...options(),
    databasePath: database.path,
    epochSeconds: clock,
    pool: grant.pool,
    selectSlot: () => "admission-slot",
  });
  const result = await admission.acquire({ ...request, waitMs: 0 });
  admission.close();
  expect(result).toMatchObject({ kind: "granted", selectedClass, lease: { createdAtS: 100 } });
  if (!("kind" in result) || result.kind !== "granted") throw new Error("Expected admission grant");
  expect(result.lease.grant).toEqual({
    tag: request.tag,
    workspaceKey: deriveWorkspaceKey(request.client, request.kind, undefined, result.lease.id),
    limits: selectedClass.limits,
  });
  const store = new LeaseStore(database.path, clock);
  expect(store.list(request.client).leases).toEqual([result.lease]);
  store.close();
});

// Kills: hashing raw concatenation, leaking raw identifiers, adding the lease ID to reuse
// keys, omitting it for repo-less leases, or not including client and kind.
test("workspace keys hash unambiguous client, kind and workspace-identity tuples", () => {
  const client = "client-one";
  const repo = "example/repo";
  const expected = "4bebf6eb3591f9ea4d615abc7b0b1a77f1b895b3fdf8f1da434f2e64c6e8135b";
  const key = deriveWorkspaceKey(client, "check", repo, "first");
  expect(key).toBe(expected);
  expect(key).toMatch(/^[0-9a-f]{64}$/);
  expect(key).not.toContain(client);
  expect(key).not.toContain(repo);
  expect(deriveWorkspaceKey(client, "check", repo, "second")).toBe(key);
  expect(deriveWorkspaceKey("client-two", "check", repo, "first")).not.toBe(key);
  expect(deriveWorkspaceKey(client, "build", repo, "first")).not.toBe(key);
  expect(deriveWorkspaceKey(client, "check", undefined, "first")).not.toBe(key);
  expect(deriveWorkspaceKey(client, "check", undefined, "first")).not.toBe(
    deriveWorkspaceKey(client, "check", undefined, "second"),
  );
  expect(deriveWorkspaceKey("a", "check", "buildb", "first")).not.toBe(
    deriveWorkspaceKey("acheck", "build", "b", "first"),
  );
});

// Kills: hashing repo and lease identities without a domain discriminator.
test("workspace keys distinguish repo identities from lease identities", () => {
  expect(deriveWorkspaceKey("client", "check", "same", "other")).not.toBe(
    deriveWorkspaceKey("client", "check", undefined, "same"),
  );
});
