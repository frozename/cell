import type { SandboxKind } from "@cell/contract";

import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { LeaseStore } from "../src/lease-store.js";
import { WorkspaceReuseStore } from "../src/workspace-reuse-store.js";
import { clock, grant, limits, temporaryDatabase } from "./fixtures.js";
import manifest from "./fixtures/lease-db/manifest.json" with { type: "json" };
import {
  admission,
  client,
  fixture,
  type GcFixture,
  placement,
  policy,
} from "./workspace-gc-fixture.js";

function endRow(
  f: GcFixture,
  row: { id: string; client?: string; kind?: SandboxKind; workspaceKey?: string },
): void {
  const { id, client: owner = client, kind = "check", workspaceKey = grant.workspaceKey } = row;
  expect(
    f.store.acquire(
      { ...grant, id, client: owner, kind, workspaceKey, slot: id, admission },
      limits,
    ).granted,
  ).toBe(true);
  f.store.workspaceGc.setOwned(id, true);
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
  const claim = reuse.claimForReuse(c, k, key, `new-${c}-${k}-${key}`, placement);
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
  expect(
    reuseOn(f, db).claimForReuse(client, "check", grant.workspaceKey, "next", placement),
  ).toEqual({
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
  expect(
    reuseOn(f, db).claimForReuse(client, "check", grant.workspaceKey, "next", placement),
  ).toBeUndefined();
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
  expect(reuse.claimForReuse("client-c", "check", "key-alpha", "x", placement)).toBeUndefined();
  expect(reuse.claimForReuse("client-a", "check", "no-such-key", "y", placement)).toBeUndefined();
  expect(reuse.claimForReuse("client-a", "check", "key-alpha", "again", placement)).toBeUndefined();
});

// Kills: adopting a live lease or one whose unit cleanup never completed.
test("active and cleanup-pending rows are not donors", () => {
  using f = fixture();
  f.acquire("live");
  f.acquire("pending");
  expect(f.store.release("pending", client).changed).toBe(true);
  using db = new Database(f.path, { strict: true });
  expect(
    reuseOn(f, db).claimForReuse(client, "check", grant.workspaceKey, "next", placement),
  ).toBeUndefined();
});

// Kills: adopting a row whose workspace ownership was never proven.
test("a donor with workspaceOwned = 0 is never adopted", () => {
  using f = fixture();
  f.acquire("unowned");
  f.release("unowned");
  using db = new Database(f.path, { strict: true });
  db.run("UPDATE leases SET workspaceOwned = 0 WHERE id = 'unowned'");
  expect(
    reuseOn(f, db).claimForReuse(client, "check", grant.workspaceKey, "next", placement),
  ).toBeUndefined();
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
      reuseOn(f, db).claimForReuse(client, "check", grant.workspaceKey, "next", placement),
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
  expect(
    reuseOn(f, db).claimForReuse(client, "check", grant.workspaceKey, "next", placement),
  ).toBeUndefined();
});

// Kills: adopting while a legacy unit without proven ownership is live or
// still awaiting cleanup.
test("a live or uncleaned legacy unit blocks reuse until it is cleaned", () => {
  using f = fixture();
  f.acquire("donor");
  f.release("donor");
  f.acquire("legacy");
  using db = new Database(f.path, { strict: true });
  db.run(
    "UPDATE leases SET workspaceOwned = 0, tag = NULL, workspaceKey = NULL, limits = NULL WHERE id = 'legacy'",
  );
  const reuse = reuseOn(f, db);
  expect(
    reuse.claimForReuse(client, "check", grant.workspaceKey, "next", placement),
  ).toBeUndefined();
  expect(f.store.release("legacy", client).changed).toBe(true);
  expect(
    reuse.claimForReuse(client, "check", grant.workspaceKey, "next", placement),
  ).toBeUndefined();
  expect(f.store.markCleaned("legacy").changed).toBe(true);
  expect(reuse.claimForReuse(client, "check", grant.workspaceKey, "next", placement)).toMatchObject(
    {
      donorId: "donor",
    },
  );
});

// Kills: adopting a preempted donor before its recorded expiry, or misrecording
// whether the reused tree needs revalidation for each donor state.
test("preempted donors wait for recorded expiry; expired and preempted need revalidation", () => {
  using f = fixture();
  expect(
    f.store.acquire(
      {
        ...grant,
        id: "preempted",
        client,
        slot: "s-p",
        ttlS: 5,
        workspaceKey: "k-preempt",
        admission,
      },
      limits,
    ).granted,
  ).toBe(true);
  f.store.workspaceGc.setOwned("preempted", true);
  expect(f.store.preempt("preempted").changed).toBe(true);
  expect(f.store.markCleaned("preempted").changed).toBe(true);
  endRow(f, { id: "released", workspaceKey: "k-release" });
  expect(
    f.store.acquire(
      {
        ...grant,
        id: "expired",
        client,
        slot: "s-e",
        ttlS: 5,
        workspaceKey: "k-expire",
        admission,
      },
      limits,
    ).granted,
  ).toBe(true);
  f.store.workspaceGc.setOwned("expired", true);
  using db = new Database(f.path, { strict: true });
  const reuse = reuseOn(f, db);
  expect(reuse.claimForReuse(client, "check", "k-preempt", "new-p", placement)).toBeUndefined();
  f.advance(5);
  f.store.expireDue();
  expect(f.store.markCleaned("expired").changed).toBe(true);
  expect(reuse.claimForReuse(client, "check", "k-preempt", "new-p", placement)).toMatchObject({
    donorId: "preempted",
    donorState: "preempted",
    endedAtS: 100,
    needsRevalidation: true,
  });
  expect(reuse.claimForReuse(client, "check", "k-expire", "new-e", placement)).toMatchObject({
    donorId: "expired",
    donorState: "expired",
    needsRevalidation: true,
  });
  expect(reuse.claimForReuse(client, "check", "k-release", "new-r", placement)).toMatchObject({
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
  expect(reuse.claimForReuse(client, "check", grant.workspaceKey, "next", placement)).toMatchObject(
    {
      donorId: "just-in-time",
    },
  );
  f.acquire("too-late");
  f.release("too-late");
  f.advance(10);
  const before = snapshot("too-late");
  expect(
    reuse.claimForReuse(client, "check", grant.workspaceKey, "next-2", placement),
  ).toBeUndefined();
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
  expect(
    reuse.claimForReuse(client, "check", grant.workspaceKey, "new-a", placement)?.donorId,
  ).toBe("adopted");
  f.advance(10);
  expect(gc.claimRetained(scope, undefined)).toBeUndefined();
  f.acquire("gc-held");
  f.release("gc-held");
  f.advance(10);
  expect(gc.claimRetained(scope, undefined)).toMatchObject({ id: "gc-held" });
  expect(
    reuse.claimForReuse(client, "check", grant.workspaceKey, "new-2", placement),
  ).toBeUndefined();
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
  expect(
    reuseA.claimForReuse(client, "check", grant.workspaceKey, "new-a", placement)?.donorId,
  ).toBe("donor");
  expect(
    reuseB.claimForReuse(client, "check", grant.workspaceKey, "new-b", placement),
  ).toBeUndefined();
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
  expect(() =>
    reuseB.claimForReuse(client, "check", grant.workspaceKey, "new-b", placement),
  ).toThrow(expect.objectContaining({ code: "SQLITE_BUSY" }));
  expect(clocks).toBe(0);
  dbA.run("ROLLBACK");
  expect(snapshot()).toEqual(before);
  expect(
    reuseB.claimForReuse(client, "check", grant.workspaceKey, "new-b", placement)?.donorId,
  ).toBe("donor");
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
    // Give the legacy rows a placement so only the taint can refuse them.
    db.run("UPDATE leases SET flavour = 'linux-container' WHERE id IN ('b', 'c')");
    const legacy = { flavour: "linux-container", classId: "standard" };
    expect(reuse.claimForReuse("d", "check", grant.workspaceKey, "next", legacy)).toBeUndefined();
    expect(reuse.claimForReuse("c", "check", grant.workspaceKey, "next", legacy)).toBeUndefined();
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
  expect(() => reuse.claimForReuse(client, "check", grant.workspaceKey, "", placement)).toThrow(
    "Invalid reuse target lease id",
  );
  expect(() => reuse.claimForReuse(client, "check", grant.workspaceKey, " ", placement)).toThrow(
    "Invalid reuse target lease id",
  );
  expect(() =>
    reuse.claimForReuse(client, "check", grant.workspaceKey, "donor", placement),
  ).toThrow("donor");
});

// Kills: dropping `AND l.movedTo IS NULL` from NEWEST_DONOR, so the newest moved
// row shadows the older unmoved donor and the claim fails outright.
test("an older unmoved donor is selected when the newest donor was already moved", () => {
  using f = fixture();
  f.acquire("old");
  f.release("old");
  f.advance(1);
  f.acquire("new");
  f.release("new");
  using db = new Database(f.path, { strict: true });
  db.run("UPDATE leases SET movedTo = 'x' WHERE id = 'new'");
  expect(
    reuseOn(f, db).claimForReuse(client, "check", grant.workspaceKey, "next", placement),
  ).toMatchObject({
    donorId: "old",
  });
  expect(db.query("SELECT movedTo FROM leases WHERE id = 'old'").get()).toEqual({
    movedTo: "next",
  });
});

// Kills: a clean release that keeps movedTo or writes taint, and a release that
// clears a claim it does not hold.
test("releaseClaim restores only the claim it holds and stays reapable", () => {
  using f = fixture();
  f.acquire("donor");
  f.release("donor");
  using db = new Database(f.path, { strict: true });
  const reuse = reuseOn(f, db);
  expect(reuse.claimForReuse(client, "check", grant.workspaceKey, "next", placement)?.donorId).toBe(
    "donor",
  );
  reuse.releaseClaim("donor", "next", { tainted: false });
  expect(
    db
      .query(
        "SELECT movedTo, adoptedAtS, needsRevalidation, tainted FROM leases WHERE id = 'donor'",
      )
      .get(),
  ).toEqual({ movedTo: null, adoptedAtS: null, needsRevalidation: null, tainted: null });
  expect(
    reuse.claimForReuse(client, "check", grant.workspaceKey, "next-2", placement)?.donorId,
  ).toBe("donor");
  reuse.releaseClaim("donor", "other", { tainted: true });
  expect(db.query("SELECT movedTo, tainted FROM leases WHERE id = 'donor'").get()).toEqual({
    movedTo: "next-2",
    tainted: null,
  });
});

// Kills: a tainted release that leaves the donor selectable, or that hides it
// from ordinary GC, which owns the tree at the donor's original path.
test("a tainted release is never claimable again but stays GC-eligible", () => {
  using f = fixture();
  f.acquire("donor");
  f.release("donor");
  using db = new Database(f.path, { strict: true });
  const reuse = reuseOn(f, db);
  reuse.claimForReuse(client, "check", grant.workspaceKey, "next", placement);
  reuse.releaseClaim("donor", "next", { tainted: true });
  expect(
    db
      .query(
        "SELECT movedTo, adoptedAtS, needsRevalidation, tainted FROM leases WHERE id = 'donor'",
      )
      .get(),
  ).toEqual({ movedTo: null, adoptedAtS: null, needsRevalidation: null, tainted: 1 });
  expect(
    reuse.claimForReuse(client, "check", grant.workspaceKey, "next-2", placement),
  ).toBeUndefined();
  f.advance(10);
  expect(
    f.store.workspaceGc.claimRetained({ client, retainS: policy.retainS }, undefined),
  ).toMatchObject({ id: "donor" });
});

// Kills: a quarantined row that a claim or ordinary GC eligibility can still
// select, double-owning the suspect tree.
test("a quarantined donor is never selectable and invisible to ordinary GC", () => {
  using f = fixture();
  f.acquire("donor");
  f.release("donor");
  using db = new Database(f.path, { strict: true });
  const reuse = reuseOn(f, db);
  reuse.claimForReuse(client, "check", grant.workspaceKey, "next", placement);
  reuse.markQuarantined("donor", "next");
  expect(
    db.query("SELECT movedTo, adoptedAtS, tainted FROM leases WHERE id = 'donor'").get(),
  ).toEqual({ movedTo: ".quarantine", adoptedAtS: 100, tainted: 1 });
  expect(
    reuse.claimForReuse(client, "check", grant.workspaceKey, "next-2", placement),
  ).toBeUndefined();
  f.advance(10);
  expect(
    f.store.workspaceGc.claimRetained({ client, retainS: policy.retainS }, undefined),
  ).toBeUndefined();
  expect(
    f.store.workspaceGc.claimQuarantined({ client, retainS: policy.retainS }, undefined),
  ).toMatchObject({ id: "donor" });
});

// Kills: marking over an existing movedTo, which would orphan another lease's
// claim bookkeeping.
test("markLeaseQuarantined only marks a row with no claim on it", () => {
  using f = fixture();
  f.acquire("marked");
  f.acquire("donor");
  f.release("donor");
  using db = new Database(f.path, { strict: true });
  const reuse = reuseOn(f, db);
  reuse.markLeaseQuarantined("marked");
  expect(db.query("SELECT movedTo, tainted FROM leases WHERE id = 'marked'").get()).toEqual({
    movedTo: ".quarantine",
    tainted: 1,
  });
  db.run("UPDATE leases SET movedTo = 'other' WHERE id = 'donor'");
  reuse.markLeaseQuarantined("donor");
  expect(db.query("SELECT movedTo, tainted FROM leases WHERE id = 'donor'").get()).toEqual({
    movedTo: "other",
    tainted: null,
  });
});

// Kills: reading a workspaces row that is gone or unparsable, or returning text
// never parsed as a manifest.
test("donorManifest parses the stored manifest or reports undefined", () => {
  using f = fixture();
  f.acquire("donor");
  using db = new Database(f.path, { strict: true });
  const reuse = reuseOn(f, db);
  expect(reuse.donorManifest("donor")).toBeUndefined();
  db.run(
    "INSERT INTO workspaces (leaseId, manifest, ready, generation) VALUES ('donor', '[{\"path\":1}]', 1, 1)",
  );
  expect(reuse.donorManifest("donor")).toEqual([{ path: 1 }]);
  db.run("UPDATE workspaces SET manifest = '{oops' WHERE leaseId = 'donor'");
  expect(reuse.donorManifest("donor")).toBeUndefined();
  f.release("donor");
  expect(reuse.donorManifest("donor")).toBeUndefined();
});

// Kills: matching a donor on client, kind and key alone across placements.
test("a donor is only claimed for the same flavour and class", () => {
  using f = fixture();
  endRow(f, { id: "donor" });
  using db = new Database(f.path, { strict: true });
  const reuse = reuseOn(f, db);
  const key = grant.workspaceKey;
  expect(
    reuse.claimForReuse(client, "check", key, "n1", { ...placement, flavour: "macos-vm" }),
  ).toBeUndefined();
  expect(
    reuse.claimForReuse(client, "check", key, "n2", { ...placement, classId: "class-b" }),
  ).toBeUndefined();
  expect(db.query("SELECT movedTo FROM leases WHERE id = 'donor'").get()).toEqual({
    movedTo: null,
  });
  expect(reuse.claimForReuse(client, "check", key, "n3", placement)?.donorId).toBe("donor");
});
