import type { SandboxKind } from "@cell/contract";

import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { LeaseStore } from "../src/lease-store.js";
import { WorkspaceReuseStore } from "../src/workspace-reuse-store.js";
import { clock, grant, limits, temporaryDatabase } from "./fixtures.js";
import manifest from "./fixtures/lease-db/manifest.json" with { type: "json" };
import { client, fixture, type GcFixture, policy } from "./workspace-gc-fixture.js";

function endRow(
  f: GcFixture,
  row: { id: string; client?: string; kind?: SandboxKind; workspaceKey?: string },
): void {
  const { id, client: owner = client, kind = "check", workspaceKey = grant.workspaceKey } = row;
  expect(
    f.store.acquire({ ...grant, id, client: owner, kind, workspaceKey, slot: id }, limits).granted,
  ).toBe(true);
  expect(f.store.release(id, owner).changed).toBe(true);
  expect(f.store.markCleaned(id).changed).toBe(true);
}

function reuseOn(f: GcFixture, db: Database): WorkspaceReuseStore {
  return new WorkspaceReuseStore(db, () => f.now, policy);
}

const propertyClients = ["client-a", "client-b"];
const propertyKinds: SandboxKind[] = ["check", "build"];
const propertyKeys = ["key-alpha", "key-beta"];

function seedDonors(f: GcFixture, db: Database): Map<string, string> {
  const expected = new Map<string, string>();
  for (const c of propertyClients) {
    for (const k of propertyKinds) {
      for (const key of propertyKeys) {
        const id = `d-${c}-${k}-${key}`;
        endRow(f, { id, client: c, kind: k, workspaceKey: key });
        expected.set(`${c}|${k}|${key}`, id);
      }
    }
  }
  f.advance(1);
  // Cross-write two decoys so their workspaceKey collides with other rows' keys
  // under a different client or kind, newer than those clients' own donors.
  endRow(f, { id: "decoy-client", client: "client-b", kind: "check", workspaceKey: "decoy-x" });
  db.run("UPDATE leases SET workspaceKey = 'key-alpha' WHERE id = 'decoy-client'");
  expected.set("client-b|check|key-alpha", "decoy-client");
  endRow(f, { id: "decoy-kind", client: "client-a", kind: "build", workspaceKey: "decoy-y" });
  db.run("UPDATE leases SET workspaceKey = 'key-alpha' WHERE id = 'decoy-kind'");
  expected.set("client-a|build|key-alpha", "decoy-kind");
  return expected;
}

function expectMatchedClaim(
  db: Database,
  reuse: WorkspaceReuseStore,
  expected: ReadonlyMap<string, string>,
  c: string,
  k: SandboxKind,
  key: string,
): void {
  const claim = reuse.claimForReuse(c, k, key, `new-${c}-${k}-${key}`);
  const wanted = expected.get(`${c}|${k}|${key}`);
  if (claim === undefined || wanted === undefined) {
    throw new Error("Missing reuse claim");
  }
  expect(claim.donorId).toBe(wanted);
  const donor: unknown = db
    .query("SELECT client, kind, workspaceKey FROM leases WHERE id = ?")
    .get(claim.donorId);
  expect(donor).toEqual({ client: c, kind: k, workspaceKey: key });
}

// Kills: picking an older donor, or losing the id tiebreak on equal endedAtS.
test("claims the newest ended donor, id breaking the endedAtS tie", () => {
  using f = fixture();
  f.acquire("old");
  f.release("old");
  f.advance(2);
  f.acquire("tie-a");
  f.acquire("tie-b");
  f.release("tie-a");
  f.release("tie-b");
  using db = new Database(f.path, { strict: true });
  expect(reuseOn(f, db).claimForReuse(client, "check", grant.workspaceKey, "next")).toEqual({
    donorId: "tie-b",
    donorState: "released",
    endedAtS: 102,
    needsRevalidation: false,
  });
});

// Kills: falling back to an older donor when the newest is unadoptable.
test("an unadoptable newest donor blocks the key without falling back", () => {
  using f = fixture();
  f.acquire("older");
  f.release("older");
  f.advance(1);
  f.acquire("newest");
  f.release("newest");
  using db = new Database(f.path, { strict: true });
  db.run("UPDATE leases SET tainted = 1 WHERE id = 'newest'");
  expect(reuseOn(f, db).claimForReuse(client, "check", grant.workspaceKey, "next")).toBeUndefined();
});

// Kills: matching the donor on the workspace key alone, so a row belonging to
// another client or kind is returned.
test("every claim matches the stored client, kind and key columns", () => {
  using f = fixture();
  using db = new Database(f.path, { strict: true });
  const reuse = reuseOn(f, db);
  const expected = seedDonors(f, db);
  for (const c of propertyClients) {
    for (const k of propertyKinds) {
      for (const key of propertyKeys) {
        expectMatchedClaim(db, reuse, expected, c, k, key);
      }
    }
  }
  expect(reuse.claimForReuse("client-c", "check", "key-alpha", "x")).toBeUndefined();
  expect(reuse.claimForReuse("client-a", "check", "no-such-key", "y")).toBeUndefined();
  expect(reuse.claimForReuse("client-a", "check", "key-alpha", "again")).toBeUndefined();
});

// Kills: adopting a live lease or one whose unit cleanup never completed.
test("active and cleanup-pending rows are not donors", () => {
  using f = fixture();
  f.acquire("live");
  f.acquire("pending");
  expect(f.store.release("pending", client).changed).toBe(true);
  using db = new Database(f.path, { strict: true });
  expect(reuseOn(f, db).claimForReuse(client, "check", grant.workspaceKey, "next")).toBeUndefined();
});

// Kills: adopting a row whose workspace ownership was never proven.
test("a donor with workspaceOwned = 0 is never adopted", () => {
  using f = fixture();
  f.acquire("unowned");
  f.release("unowned");
  using db = new Database(f.path, { strict: true });
  db.run("UPDATE leases SET workspaceOwned = 0 WHERE id = 'unowned'");
  expect(reuseOn(f, db).claimForReuse(client, "check", grant.workspaceKey, "next")).toBeUndefined();
});

// Kills: adopting a donor whose workspace_gc receipt is claimed, removing,
// reaped or absent, double-owning the retained tree.
test.each(["claimed", "removing", "reaped", "absent"] as const)(
  "a donor with a workspace_gc %s receipt is skipped",
  (state) => {
    using f = fixture();
    f.acquire("donor");
    f.release("donor");
    using db = new Database(f.path, { strict: true });
    if (state === "removing" || state === "reaped") {
      db.run(
        "INSERT INTO workspace_gc (leaseId, state, bytes, inodes, atS) VALUES ('donor', ?, 10, 2, 100)",
        [state],
      );
    } else {
      db.run("INSERT INTO workspace_gc (leaseId, state, atS) VALUES ('donor', ?, 100)", [state]);
    }
    expect(
      reuseOn(f, db).claimForReuse(client, "check", grant.workspaceKey, "next"),
    ).toBeUndefined();
  },
);

// Kills: adopting a donor already moved to another lease.
test("a donor already moved to another lease is skipped", () => {
  using f = fixture();
  f.acquire("donor");
  f.release("donor");
  using db = new Database(f.path, { strict: true });
  db.run("UPDATE leases SET movedTo = 'other-lease' WHERE id = 'donor'");
  expect(reuseOn(f, db).claimForReuse(client, "check", grant.workspaceKey, "next")).toBeUndefined();
});

// Kills: adopting while a legacy unit without proven ownership is live or
// still awaiting cleanup.
test("a live or uncleaned legacy unit blocks reuse until it is cleaned", () => {
  using f = fixture();
  f.acquire("donor");
  f.release("donor");
  f.acquire("legacy");
  using db = new Database(f.path, { strict: true });
  db.run("UPDATE leases SET workspaceOwned = 0 WHERE id = 'legacy'");
  const reuse = reuseOn(f, db);
  expect(reuse.claimForReuse(client, "check", grant.workspaceKey, "next")).toBeUndefined();
  expect(f.store.release("legacy", client).changed).toBe(true);
  expect(reuse.claimForReuse(client, "check", grant.workspaceKey, "next")).toBeUndefined();
  expect(f.store.markCleaned("legacy").changed).toBe(true);
  expect(reuse.claimForReuse(client, "check", grant.workspaceKey, "next")).toMatchObject({
    donorId: "donor",
  });
});

// Kills: adopting a preempted donor before its recorded expiry, or misrecording
// whether the reused tree needs revalidation for each donor state.
test("preempted donors wait for recorded expiry; expired and preempted need revalidation", () => {
  using f = fixture();
  expect(
    f.store.acquire(
      { ...grant, id: "preempted", client, slot: "s-p", ttlS: 5, workspaceKey: "k-preempt" },
      limits,
    ).granted,
  ).toBe(true);
  expect(f.store.preempt("preempted").changed).toBe(true);
  expect(f.store.markCleaned("preempted").changed).toBe(true);
  endRow(f, { id: "released", workspaceKey: "k-release" });
  expect(
    f.store.acquire(
      { ...grant, id: "expired", client, slot: "s-e", ttlS: 5, workspaceKey: "k-expire" },
      limits,
    ).granted,
  ).toBe(true);
  using db = new Database(f.path, { strict: true });
  const reuse = reuseOn(f, db);
  expect(reuse.claimForReuse(client, "check", "k-preempt", "new-p")).toBeUndefined();
  f.advance(5);
  f.store.expireDue();
  expect(f.store.markCleaned("expired").changed).toBe(true);
  expect(reuse.claimForReuse(client, "check", "k-preempt", "new-p")).toMatchObject({
    donorId: "preempted",
    donorState: "preempted",
    endedAtS: 100,
    needsRevalidation: true,
  });
  expect(reuse.claimForReuse(client, "check", "k-expire", "new-e")).toMatchObject({
    donorId: "expired",
    donorState: "expired",
    needsRevalidation: true,
  });
  expect(reuse.claimForReuse(client, "check", "k-release", "new-r")).toMatchObject({
    donorId: "released",
    donorState: "released",
    needsRevalidation: false,
  });
  expect(
    db
      .query(
        "SELECT id, endedAtS, expiresAtS, movedTo, adoptedAtS, needsRevalidation FROM leases ORDER BY id",
      )
      .all(),
  ).toEqual([
    {
      id: "expired",
      endedAtS: 105,
      expiresAtS: 105,
      movedTo: "new-e",
      adoptedAtS: 105,
      needsRevalidation: 1,
    },
    {
      id: "preempted",
      endedAtS: 100,
      expiresAtS: 105,
      movedTo: "new-p",
      adoptedAtS: 105,
      needsRevalidation: 1,
    },
    {
      id: "released",
      endedAtS: 100,
      expiresAtS: 110,
      movedTo: "new-r",
      adoptedAtS: 105,
      needsRevalidation: 0,
    },
  ]);
});

// Kills: adopting at or past the retention deadline, or letting a failed claim
// write bookkeeping that extends the donor's retained life.
test("the retention window is strict at its deadline and a failed claim writes nothing", () => {
  using f = fixture();
  f.acquire("just-in-time");
  f.release("just-in-time");
  f.advance(9);
  using db = new Database(f.path, { strict: true });
  const reuse = reuseOn(f, db);
  const snapshot = (id: string): unknown =>
    db
      .query(
        "SELECT endedAtS, expiresAtS, movedTo, adoptedAtS, tainted, needsRevalidation FROM leases WHERE id = ?",
      )
      .get(id);
  expect(reuse.claimForReuse(client, "check", grant.workspaceKey, "next")).toMatchObject({
    donorId: "just-in-time",
  });
  f.acquire("too-late");
  f.release("too-late");
  f.advance(10);
  const before = snapshot("too-late");
  expect(reuse.claimForReuse(client, "check", grant.workspaceKey, "next-2")).toBeUndefined();
  expect(snapshot("too-late")).toEqual(before);
  expect(db.query("SELECT COUNT(*) AS n FROM workspace_gc").get()).toEqual({ n: 0 });
});

// Kills: letting GC claim a donor moved to reuse, letting reuse claim a donor
// GC holds a receipt for, or reordering GC's oldest-first drain.
test("reuse claims hide donors from GC and GC receipts hide donors from reuse", () => {
  using f = fixture();
  using db = new Database(f.path, { strict: true });
  const reuse = reuseOn(f, db);
  const gc = f.store.workspaceGc;
  const scope = { client, retainS: policy.retainS };
  f.acquire("adopted");
  f.release("adopted");
  expect(reuse.claimForReuse(client, "check", grant.workspaceKey, "new-a")?.donorId).toBe(
    "adopted",
  );
  f.advance(10);
  expect(gc.claimRetained(scope, undefined)).toBeUndefined();
  f.acquire("gc-held");
  f.release("gc-held");
  f.advance(10);
  expect(gc.claimRetained(scope, undefined)).toMatchObject({ id: "gc-held" });
  expect(reuse.claimForReuse(client, "check", grant.workspaceKey, "new-2")).toBeUndefined();
  f.acquire("older");
  f.release("older");
  f.advance(1);
  f.acquire("newer");
  f.release("newer");
  f.advance(10);
  expect(gc.claimRetained(scope, { endedAtS: 110, id: "gc-held" })).toMatchObject({
    id: "older",
  });
});

// Kills: claiming without the movedTo IS NULL guard, letting two claimants take
// the same donor.
test("two claimants on separate handles take a donor exactly once", () => {
  using f = fixture();
  f.acquire("donor");
  f.release("donor");
  using dbA = new Database(f.path, { strict: true });
  using dbB = new Database(f.path, { strict: true });
  const reuseA = new WorkspaceReuseStore(dbA, () => f.now, policy);
  const reuseB = new WorkspaceReuseStore(dbB, () => f.now, policy);
  expect(reuseA.claimForReuse(client, "check", grant.workspaceKey, "new-a")?.donorId).toBe("donor");
  expect(reuseB.claimForReuse(client, "check", grant.workspaceKey, "new-b")).toBeUndefined();
  expect(dbA.query("SELECT id, movedTo FROM leases WHERE id = 'donor'").get()).toEqual({
    id: "donor",
    movedTo: "new-a",
  });
});

// Kills: running the claim's reads before taking the write lock, so the busy
// begin never happens or its retry is unbounded.
test("a claim under a held write lock raises SQLITE_BUSY, writes nothing, then wins", () => {
  using f = fixture();
  f.acquire("donor");
  f.release("donor");
  using dbA = new Database(f.path, { strict: true });
  using dbB = new Database(f.path, { strict: true });
  dbB.run("PRAGMA busy_timeout = 0");
  let clocks = 0;
  const reuseB = new WorkspaceReuseStore(
    dbB,
    () => {
      clocks += 1;
      return f.now;
    },
    policy,
  );
  const snapshot = (): unknown =>
    dbB.query("SELECT movedTo, adoptedAtS, needsRevalidation FROM leases WHERE id = 'donor'").get();
  const before = snapshot();
  dbA.run("BEGIN IMMEDIATE");
  expect(() => reuseB.claimForReuse(client, "check", grant.workspaceKey, "new-b")).toThrow(
    expect.objectContaining({ code: "SQLITE_BUSY" }),
  );
  expect(clocks).toBe(0);
  dbA.run("ROLLBACK");
  expect(snapshot()).toEqual(before);
  expect(reuseB.claimForReuse(client, "check", grant.workspaceKey, "new-b")?.donorId).toBe("donor");
  expect(clocks).toBe(1);
});

// Kills: adopting a row that ended before reuse bookkeeping existed, which the
// migration marks tainted.
test("a donor ended before the reuse columns existed is never claimable", () => {
  const entries: readonly { pin: string; file: string; userVersion: number }[] = manifest;
  for (const entry of entries) {
    using fresh = temporaryDatabase();
    const sql = readFileSync(join(import.meta.dir, "fixtures", "lease-db", entry.file), "utf8");
    using seed = new Database(fresh.path, { create: true });
    seed.run(sql);
    seed.close();
    const store = new LeaseStore(fresh.path, clock);
    store.close();
    using db = new Database(fresh.path, { strict: true });
    const reuse = new WorkspaceReuseStore(db, clock, policy);
    // Fixture 'b' (client d, released) and 'c' (client c, expired) ended at v9.
    expect(db.query("SELECT id, tainted FROM leases ORDER BY id").all()).toEqual([
      { id: "a", tainted: null },
      { id: "b", tainted: 1 },
      { id: "c", tainted: 1 },
    ]);
    expect(reuse.claimForReuse("d", "check", grant.workspaceKey, "next")).toBeUndefined();
    expect(reuse.claimForReuse("c", "check", grant.workspaceKey, "next")).toBeUndefined();
    expect(db.query("SELECT movedTo, adoptedAtS FROM leases WHERE id = 'b'").get()).toEqual({
      movedTo: null,
      adoptedAtS: null,
    });
  }
});

// Kills: accepting a blank or donor-colliding reuse target id.
test("a blank or donor-colliding target id is rejected", () => {
  using f = fixture();
  f.acquire("donor");
  f.release("donor");
  using db = new Database(f.path, { strict: true });
  const reuse = reuseOn(f, db);
  expect(() => reuse.claimForReuse(client, "check", grant.workspaceKey, "")).toThrow(
    "Invalid reuse target lease id",
  );
  expect(() => reuse.claimForReuse(client, "check", grant.workspaceKey, " ")).toThrow(
    "Invalid reuse target lease id",
  );
  expect(() => reuse.claimForReuse(client, "check", grant.workspaceKey, "donor")).toThrow("donor");
});
