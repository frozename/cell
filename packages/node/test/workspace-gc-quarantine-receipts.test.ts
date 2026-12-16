import type { WorkspaceTreeUsage } from "@cell/executor";

import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";

import type { WorkspaceGcDiagnostic } from "../src/workspace-gc.js";

import { STUCK_RETRIES_PER_PASS } from "../src/workspace-gc-quarantine.js";
import { collectUnderPressure, collectWorkspaces } from "../src/workspace-gc.js";
import { fixture, receipt, usage, zero } from "./workspace-gc-fixture.js";

type GcFixture = ReturnType<typeof fixture>;

const remainder = { bytes: 16, inodes: 4 };

function seedQuarantined(f: GcFixture, id: string, tree: WorkspaceTreeUsage): void {
  f.acquire(id);
  f.release(id);
  using db = new Database(f.path, { strict: true });
  db.run("UPDATE leases SET movedTo = '.quarantine', tainted = 1 WHERE id = ?", [id]);
  f.qtrees.set(id, tree);
}

function observed(f: GcFixture): {
  options: GcFixture["options"];
  diagnostics: WorkspaceGcDiagnostic[];
} {
  const diagnostics: WorkspaceGcDiagnostic[] = [];
  return {
    options: { ...f.options, onDiagnostic: (d): void => void diagnostics.push(d) },
    diagnostics,
  };
}

// Kills: two passes (two client gc verbs, or a client gc and pressure GC) both
// measuring and removing the lease-name remainder and both crediting it.
test("concurrent quarantine passes credit the lease-name remainder once", async () => {
  using f = fixture();
  seedQuarantined(f, "suspect", usage);
  f.trees.set("suspect", remainder);
  const measure = f.backend.measureWorkspaceTree;
  const both = Promise.withResolvers<undefined>();
  let waiting = 0;
  f.backend.measureWorkspaceTree = async (id): Promise<WorkspaceTreeUsage | undefined> => {
    if (++waiting === 2) both.resolve(undefined);
    await both.promise;
    return await measure(id);
  };
  const [first, second] = await Promise.all([
    collectWorkspaces(f.options),
    collectUnderPressure({
      ...f.options,
      thresholds: { minDiskGiB: 1 },
      measure: () => Promise.resolve({ freeDiskGiB: 0, freeInodesPct: 100 }),
    }),
  ]);
  expect(f.measurements).toEqual(["suspect", "suspect"]);
  expect({
    removed: first.removed + second.removed,
    bytes: first.bytes + second.bytes,
    inodes: first.inodes + second.inodes,
  }).toEqual({
    removed: 2,
    bytes: usage.bytes + remainder.bytes,
    inodes: usage.inodes + remainder.inodes,
  });
  expect(f.trees.size).toBe(0);
  expect(f.qtrees.size).toBe(0);
  using db = new Database(f.path, { strict: true });
  expect(db.query("SELECT state, bytes, inodes FROM workspace_remainder").all()).toEqual([
    { state: "reaped", ...remainder },
  ]);
  expect(f.reap()).toHaveLength(1);
});

// Kills: a remainder measured by one pass and removed by a later one being
// remeasured (and credited as absent) instead of reusing the durable receipt.
test("a measured remainder is credited from its durable receipt after a failed removal", async () => {
  using f = fixture();
  seedQuarantined(f, "suspect", usage);
  f.trees.set("suspect", remainder);
  const remove = f.backend.removeWorkspaceTree;
  f.backend.removeWorkspaceTree = (id): Promise<void> => {
    f.trees.delete(id); // the unlink landed before the failure was reported
    return Promise.reject(new Error("busy"));
  };
  expect(await collectWorkspaces(f.options)).toEqual(zero);
  f.backend.removeWorkspaceTree = remove;
  f.advance(60);
  expect(await collectWorkspaces(f.options)).toEqual({
    removed: 2,
    bytes: usage.bytes + remainder.bytes,
    inodes: usage.inodes + remainder.inodes,
  });
  expect(f.measurements).toEqual(["suspect"]);
});

// Kills: a measurement that fails on every attempt skipping the purge backoff,
// so the tree is retried at full helper timeout on every pass forever; or an
// unknown measurement ending the row as absent.
test.each([
  ["the quarantined tree", "measureQuarantinedTree"],
  ["the lease-name remainder", "measureWorkspaceTree"],
] as const)("a failed measurement of %s counts against the backoff", async (_name, port) => {
  using f = fixture();
  seedQuarantined(f, "suspect", usage);
  let calls = 0;
  f.backend[port] = (): Promise<WorkspaceTreeUsage | undefined> => {
    calls++;
    return Promise.reject(new Error("helper timed out"));
  };
  const { options, diagnostics } = observed(f);
  expect(await collectWorkspaces(options)).toEqual(zero);
  expect(diagnostics).toEqual([
    { kind: "measurement-failed", leaseId: "suspect" },
    { kind: "quarantine-purge-failed", leaseId: "suspect" },
  ]);
  // Not due yet: the next pass does not measure again.
  expect(await collectWorkspaces(options)).toEqual(zero);
  expect(calls).toBe(1);
  using db = new Database(f.path, { strict: true });
  expect(db.query("SELECT attempts, stuck FROM workspace_purge").get()).toEqual({
    attempts: 1,
    stuck: 0,
  });
  expect(receipt(db, "suspect")).toEqual({ state: "claimed", bytes: null, inodes: null });
  expect(f.qremovals).toEqual([]);
  expect(f.reap()).toEqual([]);
});

// Kills: an unbounded retry of parked rows in a single pass.
test("each pass retries a bounded number of parked rows", async () => {
  using f = fixture();
  const ids = Array.from({ length: STUCK_RETRIES_PER_PASS + 2 }, (_, i) => `parked-${String(i)}`);
  using db = new Database(f.path, { strict: true });
  for (const id of ids) {
    seedQuarantined(f, id, usage);
    db.run("INSERT INTO workspace_purge (leaseId, attempts, nextAtS, stuck) VALUES (?, 5, ?, 1)", [
      id,
      f.now,
    ]);
  }
  const first = await collectWorkspaces(f.options);
  expect(first.removed).toBe(STUCK_RETRIES_PER_PASS);
  expect(f.qremovals).toEqual(ids.slice(0, STUCK_RETRIES_PER_PASS));
  const second = await collectWorkspaces(f.options);
  expect(second.removed).toBe(2);
  expect(f.qtrees.size).toBe(0);
  expect(db.query("SELECT * FROM workspace_purge").all()).toEqual([]);
});
