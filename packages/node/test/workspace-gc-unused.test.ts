import type { UnusedWorkspace } from "@cell/executor";

import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";

import type { WorkspaceGcDiagnostic } from "../src/workspace-gc.js";

import { LEASES_PER_PASS } from "../src/workspace-gc-store.js";
import { collectUnderPressure, collectWorkspaces } from "../src/workspace-gc.js";
import { client, fixture, type GcFixture, receipt, usage, zero } from "./workspace-gc-fixture.js";

/** A backend that holds a place for each id in `reserved`, and refuses to free those in `used`. */
function reserving(f: GcFixture, reserved: Set<string>, used = new Set<string>()): string[] {
  const asked: string[] = [];
  f.backend.reclaimUnusedWorkspace = (id): Promise<UnusedWorkspace> => {
    asked.push(id);
    if (used.has(id)) return Promise.reject(new Error("in use"));
    return Promise.resolve(reserved.delete(id) ? "freed" : "nothing-reserved");
  };
  return asked;
}

// Kills: never asking for the place of a lease that ended before it owned a workspace, asking while
// that lease may still use it, removing a tree for it, or asking again once nothing is left.
test("an ended lease that never owned a workspace has its place freed once", async () => {
  using f = fixture();
  const reserved = new Set(["crashed"]);
  const asked = reserving(f, reserved);
  f.acquireUnprovisioned("crashed");
  expect(await collectWorkspaces(f.options)).toEqual(zero);
  expect(f.store.release("crashed", client).changed).toBe(true);
  expect(await collectWorkspaces(f.options)).toEqual(zero);
  expect(asked).toEqual([]);
  expect(f.store.markCleaned("crashed").changed).toBe(true);
  f.restart();
  expect(await collectWorkspaces(f.options)).toEqual(zero);
  expect(asked).toEqual(["crashed"]);
  expect(reserved.size).toBe(0);
  expect(f.measurements).toEqual([]);
  expect(f.removals).toEqual([]);
  using db = new Database(f.path);
  expect(receipt(db, "crashed")).toEqual({ state: "absent", bytes: null, inodes: null });
  await collectWorkspaces(f.options);
  expect(asked).toEqual(["crashed"]);
});

// Kills: freeing the place of a lease whose workspace was owned, of another client, or of a lease
// that is the target of an adoption.
test("only leases that never owned a workspace and are in scope are asked for", async () => {
  using f = fixture();
  const asked = reserving(f, new Set());
  f.acquire("owned");
  f.acquireUnprovisioned("other", "other-client");
  f.acquire("donor");
  f.acquireUnprovisioned("adopter");
  for (const id of ["owned", "donor", "adopter"]) f.release(id);
  f.release("other", "other-client");
  f.trees.set("owned", usage);
  using db = new Database(f.path);
  db.run("UPDATE leases SET movedTo = 'adopter' WHERE id = 'donor'");
  await collectWorkspaces(f.options);
  expect(asked).toEqual([]);
  await collectUnderPressure({
    ...f.options,
    thresholds: {},
    measure: () => Promise.reject(new Error("no thresholds, no measurement")),
  });
  expect(asked).toEqual(["other"]);
});

// Kills: recording a place as free when the backend refused or cannot tell, or letting one refusal
// stop the pass before the leases behind it.
test("a place that could not be freed is asked for again and holds up no other", async () => {
  using f = fixture();
  const used = new Set(["first"]);
  const asked = reserving(f, new Set(["first", "second"]), used);
  for (const id of ["first", "second"]) {
    f.acquireUnprovisioned(id);
    f.release(id);
    f.advance(1);
  }
  const diagnostics: WorkspaceGcDiagnostic[] = [];
  const options = {
    ...f.options,
    onDiagnostic: (diagnostic: WorkspaceGcDiagnostic): void => {
      diagnostics.push(diagnostic);
    },
  };
  expect(await collectWorkspaces(options)).toEqual(zero);
  expect(asked).toEqual(["first", "second"]);
  expect(diagnostics).toEqual([{ kind: "removal-failed", leaseId: "first" }]);
  used.clear();
  await collectWorkspaces(options);
  expect(asked).toEqual(["first", "second", "first"]);
  using db = new Database(f.path);
  expect(receipt(db, "first")).toMatchObject({ state: "absent" });

  f.acquireUnprovisioned("third");
  f.release("third");
  f.backend.reclaimUnusedWorkspace = (): Promise<UnusedWorkspace> => Promise.resolve("unproven");
  await collectWorkspaces(options);
  expect(receipt(db, "third")).toBeNull();
});

// Kills: failing the reclaim proof of a lease whose place the same pass can free.
test("the place is freed before the reclaim proof is attempted", async () => {
  using f = fixture();
  const reserved = new Set(["crashed"]);
  reserving(f, reserved);
  const proven: boolean[] = [];
  f.backend.proveWorkspaceReclaim = (id): Promise<void> => {
    proven.push(!reserved.has(id));
    return Promise.resolve();
  };
  f.acquireUnprovisioned("crashed");
  f.release("crashed");
  await collectWorkspaces({ ...f.options, reclaimProofs: true });
  expect(proven).toEqual([true]);
});

/** Adds ended leases that never owned a workspace, named and ordered `lease-0000` onwards. */
function addUnused(f: GcFixture, count: number, owner = client): string[] {
  const seed = `seed-${owner}`;
  f.acquireUnprovisioned(seed, owner);
  f.release(seed, owner);
  using db = new Database(f.path);
  const columns = db
    .query<{ name: string }, []>("SELECT name FROM pragma_table_info('leases')")
    .all()
    .map(({ name }) => name);
  const ids = Array.from({ length: count }, (_, at) => `${owner}-${String(at).padStart(4, "0")}`);
  // The trigger only keeps node code from inserting an unowned lease in one step.
  const trigger = db
    .query<{ sql: string }, []>(
      "SELECT sql FROM sqlite_schema WHERE name = 'require_workspace_owner'",
    )
    .get();
  db.run("DROP TRIGGER require_workspace_owner");
  const values = columns.map((name) => (name === "id" || name === "slot" ? "$id" : name));
  const insert = db.query<never, { $id: string }>(
    `INSERT INTO leases (${columns.join(", ")}) SELECT ${values.join(", ")} FROM leases WHERE id = '${seed}'`,
  );
  db.transaction(() => {
    for (const id of ids) insert.run({ $id: id });
  })();
  db.run(`DELETE FROM events WHERE leaseId = '${seed}'`);
  db.run(`DELETE FROM leases WHERE id = '${seed}'`);
  db.run(trigger?.sql ?? "");
  return ids;
}

// Kills: asking for a lease again after the backend said that nothing was reserved for it.
test("a lease nothing was reserved for is asked for once", async () => {
  using f = fixture();
  const ids = addUnused(f, 20);
  const asked = reserving(f, new Set());
  expect(await collectWorkspaces(f.options)).toEqual(zero);
  expect(asked).toEqual(ids);
  await collectWorkspaces(f.options);
  expect(asked).toEqual(ids);
});

// Kills: recording a lease as proven empty although its backend has no way to say so.
test("leases of a backend that reserves no place are passed over without a receipt", async () => {
  using f = fixture();
  const [first = ""] = addUnused(f, 3);
  expect(await collectWorkspaces(f.options)).toEqual(zero);
  using db = new Database(f.path);
  expect(receipt(db, first)).toBeNull();
  const asked = reserving(f, new Set());
  await collectWorkspaces(f.options);
  expect(asked).toHaveLength(3);
});

// Kills: a pass that asks for every such lease however many there are, one that starts at the same
// lease each time and so never reaches those behind leases that stay unproven, or one whose place
// in one client's leases decides where another client's pass starts.
test("passes ask for a bounded number of leases each and reach every one in turn", async () => {
  using f = fixture();
  const ids = addUnused(f, LEASES_PER_PASS + 10);
  const others = addUnused(f, 5, "other-client");
  const asked = reserving(f, new Set(), new Set([...ids, ...others]));
  await collectWorkspaces(f.options);
  expect(asked.splice(0)).toEqual(ids.slice(0, LEASES_PER_PASS));
  await collectWorkspaces({ ...f.options, client: "other-client" });
  expect(asked.splice(0)).toEqual(others);
  await collectWorkspaces(f.options);
  expect(asked.splice(0)).toEqual(ids.slice(LEASES_PER_PASS));
  await collectWorkspaces(f.options);
  expect(asked.splice(0)).toEqual(ids.slice(0, LEASES_PER_PASS));
});

// Kills: ending one pass with nothing asked when the last one stopped exactly behind the last lease.
test("a pass that starts behind the last lease goes on at the first one", async () => {
  using f = fixture();
  const ids = addUnused(f, LEASES_PER_PASS);
  const asked = reserving(f, new Set(), new Set(ids));
  await collectWorkspaces(f.options);
  await collectWorkspaces(f.options);
  expect(asked).toEqual([...ids, ...ids]);
});

// Kills: a pass over leases whose answers take no I/O that keeps timers and requests from running
// until it ends, or that does not look at its signal between two leases.
test("the event loop turns between two leases, and an abort ends the pass there", async () => {
  using f = fixture();
  addUnused(f, 100);
  const stop = new AbortController();
  let turns = 0;
  let turning = true;
  const turn = (): void => {
    turns += 1;
    if (turning) setImmediate(turn);
  };
  const asked: { id: string; turns: number }[] = [];
  f.backend.reclaimUnusedWorkspace = (id): Promise<UnusedWorkspace> => {
    asked.push({ id, turns });
    if (asked.length === 50)
      setImmediate(() => {
        stop.abort();
      });
    return Promise.resolve("unproven");
  };
  setImmediate(turn);
  await collectWorkspaces({ ...f.options, signal: stop.signal });
  turning = false;
  expect(new Set(asked.map((ask) => ask.turns)).size).toBe(asked.length);
  expect(asked.length).toBeGreaterThanOrEqual(50);
  expect(asked.length).toBeLessThan(55);
});

// Kills: a proof pass that asks for every lease however many there are, that starts at the same
// lease each time and so never reaches those behind leases that stay unproven, that takes its
// place from another client's leases or from the pass over unused ones.
test("passes prove a bounded number of leases each and reach every one in turn", async () => {
  using f = fixture();
  const ids = addUnused(f, LEASES_PER_PASS + 10);
  const others = addUnused(f, 5, "other-client");
  const asked: string[] = [];
  f.backend.proveWorkspaceReclaim = (id): Promise<never> => {
    asked.push(id);
    return Promise.reject(new Error("unproven"));
  };
  const options = { ...f.options, reclaimProofs: true };
  await collectWorkspaces(options);
  expect(asked.splice(0)).toEqual(ids.slice(0, LEASES_PER_PASS));
  await collectWorkspaces({ ...options, client: "other-client" });
  expect(asked.splice(0)).toEqual(others);
  await collectWorkspaces(options);
  expect(asked.splice(0)).toEqual(ids.slice(LEASES_PER_PASS));
  await collectWorkspaces(options);
  expect(asked.splice(0)).toEqual(ids.slice(0, LEASES_PER_PASS));
});

// Kills: recording a proof for a lease whose backend has no way to give one, which would let
// retention drop it, or reporting that lease as a failure.
test("leases of a backend that proves no reclaim are passed over without a proof", async () => {
  using f = fixture();
  const ids = addUnused(f, 3);
  const diagnostics: WorkspaceGcDiagnostic[] = [];
  const options = {
    ...f.options,
    reclaimProofs: true,
    onDiagnostic: (diagnostic: WorkspaceGcDiagnostic): void => {
      diagnostics.push(diagnostic);
    },
  };
  using db = new Database(f.path);
  const proven = (): unknown[] =>
    db.query("SELECT leaseId FROM workspace_reclaim_proof ORDER BY leaseId").values().flat();
  delete f.backend.proveWorkspaceReclaim;
  expect(await collectWorkspaces(options)).toEqual(zero);
  expect(proven()).toEqual([]);
  expect(diagnostics).toEqual([]);
  f.backend.proveWorkspaceReclaim = (): Promise<void> => Promise.resolve();
  await collectWorkspaces(options);
  expect(proven()).toEqual(ids);
});

// Kills: proofs that take no I/O keeping timers and requests from running until the pass ends, or
// a pass that does not look at its signal between two leases.
test("the event loop turns between two proofs, and an abort ends the pass there", async () => {
  using f = fixture();
  addUnused(f, 100);
  const stop = new AbortController();
  let asked = 0;
  f.backend.proveWorkspaceReclaim = (): Promise<void> => {
    asked += 1;
    if (asked === 50)
      setImmediate(() => {
        stop.abort();
      });
    return Promise.resolve();
  };
  await collectWorkspaces({ ...f.options, reclaimProofs: true, signal: stop.signal });
  expect(asked).toBeGreaterThanOrEqual(50);
  expect(asked).toBeLessThan(55);
});
