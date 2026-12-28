import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { LEASE_SCHEMA_VERSION, parseEvent, parseLease } from "../src/lease-schema.js";
import { hasLeaseSchema } from "../src/lease-state-probe.js";
import { LeaseStoreError, type LeaseStoreErrorCode } from "../src/lease-store-error.js";
import { LeaseStore } from "../src/lease-store.js";
import { clock, temporaryDatabase, thrownBy } from "./fixtures.js";
import manifest from "./fixtures/lease-db/manifest.json" with { type: "json" };

type FixtureEntry = { pin: string; file: string; userVersion: number };

function columnNames(db: Database, table: "leases" | "events"): string[] {
  return db
    .query<{ name: string }, [string]>("SELECT name FROM pragma_table_info(?) ORDER BY cid")
    .all(table)
    .map((row) => row.name);
}

function tableRows(db: Database, table: "leases" | "events"): Record<string, unknown>[] {
  return db.query<Record<string, unknown>, []>(`SELECT * FROM ${table} ORDER BY id`).all();
}

function projectRows(
  rows: readonly Record<string, unknown>[],
  columns: readonly string[],
): Record<string, unknown>[] {
  return rows.map((row) => {
    const projected: Record<string, unknown> = {};
    for (const column of columns) {
      projected[column] = row[column];
    }
    return projected;
  });
}

function eventHighWater(db: Database): number {
  const row = db
    .query<{ seq: number }, []>(
      "SELECT COALESCE(MAX(seq), 0) AS seq FROM sqlite_sequence WHERE name = 'events'",
    )
    .get();
  return row?.seq ?? 0;
}

// Kills: dropping the recorded pin from the manifest, skipping a fixture, rewriting
// lease or event rows during open, losing columns a later migration adds, rejecting
// the migrated schema as unready, or lowering the events sequence high-water mark.
test("every vendored-pin fixture migrates to head preserving leases and events", () => {
  const entries: readonly FixtureEntry[] = manifest;
  expect(entries.map((entry) => entry.pin)).toContain("8948fb2503e180f7d06bd9081a3acaa8cf98dabf");
  for (const entry of entries) {
    using fresh = temporaryDatabase();
    const sql = readFileSync(join(import.meta.dir, "fixtures", "lease-db", entry.file), "utf8");
    using seed = new Database(fresh.path, { create: true });
    seed.run(sql);
    expect(seed.query("PRAGMA user_version").get()).toEqual({
      user_version: entry.userVersion,
    });
    const leaseColumns = columnNames(seed, "leases");
    const eventColumns = columnNames(seed, "events");
    const beforeLeases = tableRows(seed, "leases");
    const beforeEvents = tableRows(seed, "events");
    const sequenceBefore = eventHighWater(seed);
    seed.close();

    const store = new LeaseStore(fresh.path, clock);
    store.close();

    using check = new Database(fresh.path);
    expect(check.query("PRAGMA user_version").get()).toEqual({
      user_version: LEASE_SCHEMA_VERSION,
    });
    expect(hasLeaseSchema(check)).toBe(true);
    const afterLeases = tableRows(check, "leases");
    const afterEvents = tableRows(check, "events");
    expect(afterLeases.length).toBe(beforeLeases.length);
    expect(afterEvents.length).toBe(beforeEvents.length);
    expect(beforeLeases.length).toBeGreaterThan(0);
    expect(beforeEvents.length).toBeGreaterThan(0);
    expect(projectRows(afterLeases, leaseColumns)).toEqual(projectRows(beforeLeases, leaseColumns));
    expect(projectRows(afterEvents, eventColumns)).toEqual(projectRows(beforeEvents, eventColumns));
    expect(afterLeases.map((row) => parseLease(row).id)).toEqual(
      beforeLeases.map((row) => String(row["id"])),
    );
    expect(afterEvents.map((row) => parseEvent(row).id)).toEqual(
      beforeEvents.map((row) => parseEvent(row).id),
    );
    expect(eventHighWater(check)).toBeGreaterThanOrEqual(sequenceBefore);
  }
});

// Kills: shipping the reuse columns without bumping the schema version, rebuilding
// the leases table instead of adding columns, or losing the ownership trigger and
// the reuse index on the way; the v11 purge backoff table is additive too.
test("the reuse columns and purge backoff table arrive additively", () => {
  expect(LEASE_SCHEMA_VERSION).toBe(13);
  const entries: readonly FixtureEntry[] = manifest;
  expect(entries.map((entry) => entry.userVersion)).toEqual([9]);
  for (const entry of entries) {
    using fresh = temporaryDatabase();
    const sql = readFileSync(join(import.meta.dir, "fixtures", "lease-db", entry.file), "utf8");
    using seed = new Database(fresh.path, { create: true });
    seed.run(sql);
    seed.close();
    const store = new LeaseStore(fresh.path, clock);
    store.close();
    using check = new Database(fresh.path);
    expect(check.query("PRAGMA user_version").get()).toEqual({ user_version: 13 });
    const columns = columnNames(check, "leases");
    for (const column of [
      "movedTo",
      "adoptedAtS",
      "tainted",
      "needsRevalidation",
      "unitReplacementAtS",
    ]) {
      expect(columns).toContain(column);
    }
    for (const row of tableRows(check, "leases")) {
      if (row["state"] === "active") {
        expect(row["tainted"]).toBeNull();
      } else {
        expect(row["tainted"]).toBe(1);
      }
      expect(row["movedTo"]).toBeNull();
      expect(row["adoptedAtS"]).toBeNull();
      expect(row["needsRevalidation"]).toBeNull();
      expect(row["unitReplacementAtS"]).toBeNull();
    }
    expect(
      check
        .query<{ name: string }, []>(
          "SELECT name FROM sqlite_schema WHERE type = 'index' AND name = 'leases_reuse'",
        )
        .all(),
    ).toEqual([{ name: "leases_reuse" }]);
    expect(check.query("SELECT * FROM workspace_purge").all()).toEqual([]);
    expect(() =>
      check.run(`
      INSERT INTO leases (id, client, kind, class, pool, slot, memGiB, cpuPct,
        createdAtS, expiresAtS, maxTtlS, lastActivityS, state)
      VALUES ('late', 'legacy', 'check', 'small', 'p', 's', 1, 100, 100, 110, 10, 100, 'active')
    `),
    ).toThrow("lease workspace ownership is required");
  }
});

// Kills: leaving the donor lookup of every collection pass to scan the lease table in a new store, in
// one from before the index, or in one where lease history retention had already built it.
test.each(["a new store", "a store without the index", "a store that has the index"])(
  "%s looks up the donors of a lease by index",
  (kind) => {
    using fresh = temporaryDatabase();
    new LeaseStore(fresh.path, clock).close();
    using db = new Database(fresh.path);
    if (kind !== "a new store") db.run("PRAGMA user_version = 12");
    if (kind === "a store without the index") db.run("DROP INDEX leases_by_adopter");
    new LeaseStore(fresh.path, clock).close();
    expect(db.query("PRAGMA user_version").get()).toEqual({ user_version: 13 });
    expect(hasLeaseSchema(db)).toBe(true);
    const plan = db
      .query<{ detail: string }, []>(
        "EXPLAIN QUERY PLAN SELECT 1 FROM leases AS adoption WHERE adoption.movedTo = 'a'",
      )
      .all();
    expect(plan.map(({ detail }) => detail).join()).toContain("leases_by_adopter");
  },
);

// Kills: accepting a database written by a newer build, or refusing it with an
// untyped error that hides the found and supported versions.
test("a database newer than this build is refused with LeaseStoreError code schema-newer-than-build", () => {
  using fresh = temporaryDatabase();
  using seed = new Database(fresh.path, { create: true });
  seed.run(`PRAGMA user_version = ${String(LEASE_SCHEMA_VERSION + 1)}`);
  const caught = thrownBy(() => {
    new LeaseStore(fresh.path, clock).close();
  });
  expect(caught).toBeInstanceOf(LeaseStoreError);
  if (caught instanceof LeaseStoreError) {
    expect(caught.code).toBe("schema-newer-than-build");
    expect(caught.found).toBe(LEASE_SCHEMA_VERSION + 1);
    expect(caught.supported).toBe(LEASE_SCHEMA_VERSION);
    expect(caught.message).toBe(
      `Unsupported lease database schema version ${String(LEASE_SCHEMA_VERSION + 1)}`,
    );
  }
  expect(seed.query("PRAGMA user_version").get()).toEqual({
    user_version: LEASE_SCHEMA_VERSION + 1,
  });
  expect(seed.query("SELECT name FROM sqlite_schema").all()).toEqual([]);
});

// Kills: accepting a malformed schema version, or reporting it under the
// newer-than-build code instead of schema-version-invalid.
test("a malformed schema version is refused with code schema-version-invalid", () => {
  using fresh = temporaryDatabase();
  using seed = new Database(fresh.path, { create: true });
  seed.run("PRAGMA user_version = -1");
  const caught = thrownBy(() => {
    new LeaseStore(fresh.path, clock).close();
  });
  expect(caught).toBeInstanceOf(LeaseStoreError);
  if (caught instanceof LeaseStoreError) {
    expect(caught.code).toBe("schema-version-invalid");
    expect(caught.found).toBeUndefined();
    expect(caught.supported).toBe(LEASE_SCHEMA_VERSION);
    expect(caught.message).toBe("Invalid lease database schema version");
  }
});

function describeCode(code: LeaseStoreErrorCode): string {
  switch (code) {
    case "schema-newer-than-build":
      return "newer";
    case "schema-version-invalid":
      return "invalid";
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
    default: {
      const exhaustive: never = code;
      return exhaustive;
    }
  }
}

// Kills: widening LeaseStoreErrorCode without handling the new member, which the
// never default turns into a compile error.
test("lease store error codes stay a closed union", () => {
  expect(describeCode("schema-newer-than-build")).toBe("newer");
  expect(describeCode("schema-version-invalid")).toBe("invalid");
  expect(describeCode("LEASE_STORE_MISSING")).toBe("missing");
});
