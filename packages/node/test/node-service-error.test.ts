import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import {
  createNodeService,
  LeaseStoreError,
  type LeaseStoreErrorCode,
  NodeServiceError,
  type NodeServiceErrorCode,
} from "../src/index.js";
import { LEASE_SCHEMA_VERSION } from "../src/lease-schema.js";
import { LeaseStore } from "../src/lease-store.js";
import { clock, grant, limits, temporaryDatabase, thrownBy } from "./fixtures.js";
import { configure } from "./node-service-fixture.js";

function describeCode(code: NodeServiceErrorCode): string {
  switch (code) {
    case "schema-newer-than-build":
      return "newer";
    case "schema-version-invalid":
      return "invalid-schema";
    case "LEASE_STORE_EMPTY":
      return "empty";
    case "LEASE_STORE_MISSING":
      return "missing";
    case "LEASE_STORE_NO_SCHEMA":
      return "no-schema";
    case "LEASE_STORE_ORPHAN_SIDECAR":
      return "orphan-sidecar";
    case "LEASE_STORE_UNVERIFIABLE":
      return "unverifiable";
    case "INVALID_CONFIGURATION":
      return "configuration";
    case "LEASE_STORE_CORRUPT":
      return "corrupt";
    default: {
      const exhaustive: never = code;
      return exhaustive;
    }
  }
}

function expectNodeFailure(run: () => void, code: NodeServiceErrorCode, message: string): void {
  const caught = thrownBy(run);
  expect(caught).toBeInstanceOf(NodeServiceError);
  if (caught instanceof NodeServiceError) {
    expect(caught.code).toBe(code);
    expect(caught.message).toBe(message);
  }
}

function expectLeaseOpenFailure(path: string, code: LeaseStoreErrorCode): void {
  const caught = thrownBy(() => {
    new LeaseStore(path, clock).close();
  });
  expect(caught).toBeInstanceOf(LeaseStoreError);
  expect(caught).toBeInstanceOf(NodeServiceError);
  if (caught instanceof LeaseStoreError) expect(caught.code).toBe(code);
}

function seedDatabase(path: string, statements: readonly string[]): void {
  const seed = new Database(path, { create: true, strict: true });
  try {
    for (const statement of statements) seed.run(statement);
  } finally {
    seed.close();
  }
}

// Kills: throwing a plain TypeError, a wrong code or a rewritten message for invalid service configuration.
test("invalid service configuration throws INVALID_CONFIGURATION", async () => {
  using db = temporaryDatabase();
  const { deps } = configure(db.path);
  const failure: unknown = await createNodeService({
    ...deps,
    workspaceReuse: "bogus" as never,
  }).catch((error: unknown) => error);
  expect(failure).toBeInstanceOf(NodeServiceError);
  if (failure instanceof NodeServiceError) {
    expect(failure.code).toBe("INVALID_CONFIGURATION");
    expect(failure.message).toBe("Invalid workspace reuse mode");
  }
});

// Kills: throwing a plain Error or a wrong code when startup inventory reads a corrupt lease row.
test("a corrupt lease row throws LEASE_STORE_CORRUPT", () => {
  using database = temporaryDatabase();
  const store = new LeaseStore(database.path, clock);
  try {
    expect(store.acquire(grant, limits).granted).toBe(true);
    using write = new Database(database.path);
    write.run("UPDATE leases SET kind = 'not-a-kind'");
    expectNodeFailure(
      () => store.unconfirmedUnits(),
      "LEASE_STORE_CORRUPT",
      "Invalid stored lease row",
    );
  } finally {
    store.close();
  }
});

// Kills: accepting a newer schema or opening it without the lease-store and node-service types.
test("a newer store schema throws schema-newer-than-build", () => {
  using fresh = temporaryDatabase();
  seedDatabase(fresh.path, [`PRAGMA user_version = ${String(LEASE_SCHEMA_VERSION + 1)}`]);
  expectLeaseOpenFailure(fresh.path, "schema-newer-than-build");
});

// Kills: treating an empty store file as a first start or losing its typed node-service code.
test("an empty store file throws LEASE_STORE_EMPTY", () => {
  using fresh = temporaryDatabase();
  writeFileSync(fresh.path, "");
  expectLeaseOpenFailure(fresh.path, "LEASE_STORE_EMPTY");
});

// Kills: recreating a provisioned store that has gone missing or losing its typed code.
test("a missing provisioned store throws LEASE_STORE_MISSING", () => {
  using fresh = temporaryDatabase();
  writeFileSync(`${fresh.path}.provisioned`, "cell lease store provisioned v1\n");
  expectLeaseOpenFailure(fresh.path, "LEASE_STORE_MISSING");
});

// Kills: migrating a foreign database as a first start or losing its typed code.
test("a store file without the lease schema throws LEASE_STORE_NO_SCHEMA", () => {
  using fresh = temporaryDatabase();
  seedDatabase(fresh.path, ["CREATE TABLE scratch (x)"]);
  expectLeaseOpenFailure(fresh.path, "LEASE_STORE_NO_SCHEMA");
});

// Kills: discarding an orphaned sidecar by provisioning over it or losing its typed code.
test("an orphaned store sidecar throws LEASE_STORE_ORPHAN_SIDECAR", () => {
  using fresh = temporaryDatabase();
  writeFileSync(`${fresh.path}-wal`, "stale");
  expectLeaseOpenFailure(fresh.path, "LEASE_STORE_ORPHAN_SIDECAR");
});

// Kills: treating an ambiguous filesystem answer as a first start or losing its typed code.
test("an unverifiable store path throws LEASE_STORE_UNVERIFIABLE", () => {
  using fresh = temporaryDatabase();
  const blocker = join(dirname(fresh.path), "not-a-directory");
  writeFileSync(blocker, "x");
  expectLeaseOpenFailure(join(blocker, "leases.sqlite"), "LEASE_STORE_UNVERIFIABLE");
});

// Kills: duplicating or detaching the existing lease-store type instead of fitting it into NodeServiceError.
test("lease store open failures are node service errors with their original codes", () => {
  using fresh = temporaryDatabase();
  using seed = new Database(fresh.path, { create: true });
  seed.run("PRAGMA user_version = -1");
  const caught = thrownBy(() => {
    new LeaseStore(fresh.path, clock).close();
  });
  expect(caught).toBeInstanceOf(LeaseStoreError);
  expect(caught).toBeInstanceOf(NodeServiceError);
  if (caught instanceof LeaseStoreError) {
    expect(caught.code).toBe("schema-version-invalid");
    expect(caught.message).toBe("Invalid lease database schema version");
  }
});

// Kills: widening NodeServiceErrorCode without handling the new member, which the never default turns into a compile error.
test("node service error codes stay a closed union", () => {
  expect(describeCode("schema-newer-than-build")).toBe("newer");
  expect(describeCode("schema-version-invalid")).toBe("invalid-schema");
  expect(describeCode("LEASE_STORE_EMPTY")).toBe("empty");
  expect(describeCode("LEASE_STORE_MISSING")).toBe("missing");
  expect(describeCode("LEASE_STORE_NO_SCHEMA")).toBe("no-schema");
  expect(describeCode("LEASE_STORE_ORPHAN_SIDECAR")).toBe("orphan-sidecar");
  expect(describeCode("LEASE_STORE_UNVERIFIABLE")).toBe("unverifiable");
  expect(describeCode("INVALID_CONFIGURATION")).toBe("configuration");
  expect(describeCode("LEASE_STORE_CORRUPT")).toBe("corrupt");
});
