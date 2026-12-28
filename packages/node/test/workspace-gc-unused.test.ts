import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";

import type { WorkspaceGcDiagnostic } from "../src/workspace-gc.js";

import { collectUnderPressure, collectWorkspaces } from "../src/workspace-gc.js";
import { client, fixture, type GcFixture, receipt, usage, zero } from "./workspace-gc-fixture.js";

/** A backend that holds a place for each id in `reserved`, and refuses to free those in `used`. */
function reserving(f: GcFixture, reserved: Set<string>, used = new Set<string>()): string[] {
  const asked: string[] = [];
  f.backend.reclaimUnusedWorkspace = (id): Promise<boolean> => {
    asked.push(id);
    if (used.has(id)) return Promise.reject(new Error("in use"));
    reserved.delete(id);
    return Promise.resolve(true);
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
  f.backend.reclaimUnusedWorkspace = (): Promise<boolean> => Promise.resolve(false);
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
