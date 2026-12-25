import type { WorkspaceTreeUsage } from "@cell/executor";

import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";

import { STUCK_RETRIES_PER_PASS } from "../src/workspace-gc-quarantine.js";
import { PURGE_ATTEMPT_CAP } from "../src/workspace-gc-store.js";
import { collectWorkspaces, type WorkspaceGcDiagnostic } from "../src/workspace-gc.js";
import { fixture, type GcFixture, one, receipt, usage, zero } from "./workspace-gc-fixture.js";

const id = "retained";
/** The waits between the failed measurements that come before the last one. */
const waits = [60, 120, 240, 480];
const uncredited = { removed: 1, bytes: 0, inodes: 0 };

type Measure = "measureWorkspaceTree" | "measureQuarantinedTree";

function ended(f: GcFixture, lease = id): void {
  f.acquire(lease);
  f.release(lease);
  f.trees.set(lease, usage);
}

function retained(): GcFixture {
  const f = fixture();
  ended(f);
  f.advance(10);
  return f;
}

function quarantine(db: Database): void {
  db.run("UPDATE leases SET movedTo = '.quarantine', tainted = 1 WHERE id = ?", [id]);
}

/** Make every measurement of one path fail, and count them. */
function unmeasurable(f: GcFixture, port: Measure = "measureWorkspaceTree"): { calls: number } {
  const seen = { calls: 0 };
  f.backend[port] = (): Promise<WorkspaceTreeUsage | undefined> => {
    seen.calls++;
    return Promise.reject(new Error("helper timed out"));
  };
  return seen;
}

/** Run every measurement attempt but the last; each pass fails and waits out its backoff. */
async function exhaust(f: GcFixture): Promise<void> {
  for (const wait of waits) {
    expect(await collectWorkspaces(f.options)).toEqual(zero);
    f.advance(wait);
  }
}

const backoff = (db: Database): unknown =>
  db.query("SELECT attempts, nextAtS, stuck FROM workspace_purge").get();

// Kills: measuring an unmeasurable retained tree again on every pass, a backoff that does not grow,
// removing the tree before the attempts are spent, never removing it, or crediting it a size.
test("a retained tree that cannot be measured backs off, then is removed without a size", async () => {
  using f = retained();
  using db = new Database(f.path);
  const seen = unmeasurable(f);
  const diagnostics: WorkspaceGcDiagnostic[] = [];
  const options = {
    ...f.options,
    onDiagnostic: (d: WorkspaceGcDiagnostic): void => void diagnostics.push(d),
  };
  expect(waits).toHaveLength(PURGE_ATTEMPT_CAP - 1);
  for (const [index, wait] of waits.entries()) {
    expect(await collectWorkspaces(options)).toEqual(zero);
    f.advance(wait - 1);
    expect(await collectWorkspaces(options)).toEqual(zero);
    expect(seen.calls).toBe(index + 1);
    f.advance(1);
  }
  expect(f.removals).toEqual([]);
  expect(receipt(db, id)).toEqual({ state: "claimed", bytes: null, inodes: null });
  expect(await collectWorkspaces(options)).toEqual(uncredited);
  expect(f.removals).toEqual([id]);
  expect(receipt(db, id)).toEqual({ state: "reaped", bytes: 0, inodes: 0 });
  expect(f.reap()).toMatchObject([{ leaseId: id }]);
  expect(backoff(db)).toBeNull();
  expect(diagnostics).toEqual(
    Array.from({ length: PURGE_ATTEMPT_CAP }, () => ({ kind: "measurement-failed", leaseId: id })),
  );
  expect(await collectWorkspaces(options)).toEqual(zero);
});

// Kills: a tree that keeps failing holding up the other trees of the pass, or a tree measured after
// earlier failures being removed without its size.
test("a failing tree does not hold up another, and a later measurement is credited", async () => {
  using f = retained();
  ended(f, "other");
  f.advance(10);
  const { measureWorkspaceTree } = f.backend;
  f.backend.measureWorkspaceTree = (lease): Promise<WorkspaceTreeUsage | undefined> =>
    lease === id ? Promise.reject(new Error("helper timed out")) : measureWorkspaceTree(lease);
  expect(await collectWorkspaces(f.options)).toEqual(one);
  expect(f.removals).toEqual(["other"]);
  f.backend.measureWorkspaceTree = measureWorkspaceTree;
  f.advance(60);
  expect(await collectWorkspaces(f.options)).toEqual(one);
  expect(f.removals).toEqual(["other", id]);
});

// Kills: removing an unmeasured tree without rechecking under the write lock that its lease has
// ended, was not adopted, is not reserved by a move and is past its retention.
test.each([
  ["a lease that is live again", "UPDATE leases SET state = 'active', endedAtS = NULL"],
  ["a lease whose cleanup is pending", "UPDATE leases SET cleanupPending = 1"],
  ["an adopted tree", "UPDATE leases SET movedTo = 'adopter'"],
  ["a tree inside its retention", "UPDATE leases SET endedAtS = endedAtS + 100000"],
  [
    "a tree a move may still rename",
    "INSERT INTO workspace_move SELECT id, endedAtS, 0 FROM leases",
  ],
])("the last failed measurement never removes %s", async (_name, change) => {
  using f = retained();
  using db = new Database(f.path);
  unmeasurable(f);
  await exhaust(f);
  f.backend.measureWorkspaceTree = (): Promise<never> => {
    db.run(change);
    return Promise.reject(new Error("helper timed out"));
  };
  expect(await collectWorkspaces(f.options)).toEqual(zero);
  expect(f.removals).toEqual([]);
  expect(receipt(db, id)).toEqual({ state: "claimed", bytes: null, inodes: null });
});

// Kills: counting a measurement that failed while its caller aborted, or removing on it.
test("a measurement that fails as the pass is aborted is not an attempt", async () => {
  using f = retained();
  using db = new Database(f.path);
  unmeasurable(f);
  await exhaust(f);
  const spent = backoff(db);
  expect(spent).toMatchObject({ attempts: PURGE_ATTEMPT_CAP - 1 });
  const controller = new AbortController();
  f.backend.measureWorkspaceTree = (): Promise<never> => {
    controller.abort();
    return Promise.reject(new Error("helper stopped"));
  };
  expect(await collectWorkspaces({ ...f.options, signal: controller.signal })).toEqual(zero);
  expect(f.removals).toEqual([]);
  expect(backoff(db)).toEqual(spent);
});

// Kills: overlapping passes each counting the same failing window, which spends every attempt at once.
test("overlapping passes count one failed measurement", async () => {
  using f = retained();
  using db = new Database(f.path);
  const both = Promise.withResolvers<undefined>();
  let waiting = 0;
  f.backend.measureWorkspaceTree = async (): Promise<never> => {
    if (++waiting === PURGE_ATTEMPT_CAP) both.resolve(undefined);
    await both.promise;
    throw new Error("helper timed out");
  };
  const passes = Array.from({ length: PURGE_ATTEMPT_CAP }, () => collectWorkspaces(f.options));
  expect(await Promise.all(passes)).toEqual(passes.map(() => zero));
  expect(f.removals).toEqual([]);
  expect(backoff(db)).toEqual({ attempts: 1, nextAtS: f.now + 60, stuck: 0 });
});

// Kills: a late failure leaving a backoff row behind a terminal receipt, which keeps the ended
// lease's history from ever being pruned.
test("a failure reported after another pass reaped the tree records no backoff", async () => {
  using f = retained();
  using db = new Database(f.path);
  const { measureWorkspaceTree } = f.backend;
  const started = Promise.withResolvers<undefined>();
  const resume = Promise.withResolvers<undefined>();
  f.backend.measureWorkspaceTree = async (): Promise<never> => {
    started.resolve(undefined);
    await resume.promise;
    throw new Error("helper timed out");
  };
  const late = collectWorkspaces(f.options);
  await started.promise;
  f.backend.measureWorkspaceTree = measureWorkspaceTree;
  expect(await collectWorkspaces(f.options)).toEqual(one);
  resume.resolve(undefined);
  expect(await late).toEqual(zero);
  expect(receipt(db, id)).toEqual({ state: "reaped", ...usage });
  expect(backoff(db)).toBeNull();
});

// Kills: retrying a failing removal on every pass, or letting the failed measurements before it use
// up the removal's own attempts.
test("a failing removal of an unmeasured tree starts its own backoff", async () => {
  using f = retained();
  using db = new Database(f.path);
  const seen = unmeasurable(f);
  await exhaust(f);
  const { removeWorkspaceTree } = f.backend;
  let tried = 0;
  f.backend.removeWorkspaceTree = (): Promise<void> => {
    tried++;
    return Promise.reject(new Error("unlink failed"));
  };
  expect(await collectWorkspaces(f.options)).toEqual(zero);
  expect(await collectWorkspaces(f.options)).toEqual(zero);
  expect(tried).toBe(1);
  expect(receipt(db, id)).toEqual({ state: "removing", bytes: 0, inodes: 0 });
  expect(backoff(db)).toEqual({ attempts: 1, nextAtS: f.now + 60, stuck: 0 });
  f.backend.removeWorkspaceTree = removeWorkspaceTree;
  f.advance(60);
  expect(await collectWorkspaces(f.options)).toEqual(uncredited);
  expect(seen.calls).toBe(PURGE_ATTEMPT_CAP);
  expect(backoff(db)).toBeNull();
});

// Kills: an unbounded retry of parked retained rows in a single pass.
test("each pass retries a bounded number of parked retained trees", async () => {
  using f = fixture();
  using db = new Database(f.path);
  const ids = Array.from({ length: STUCK_RETRIES_PER_PASS + 2 }, (_, i) => `parked-${String(i)}`);
  for (const lease of ids) {
    ended(f, lease);
    db.run("INSERT INTO workspace_purge VALUES (?, ?, ?, 1)", [lease, PURGE_ATTEMPT_CAP, f.now]);
  }
  f.advance(10);
  expect(await collectWorkspaces(f.options)).toMatchObject({ removed: STUCK_RETRIES_PER_PASS });
  expect(f.removals).toEqual(ids.slice(0, STUCK_RETRIES_PER_PASS));
  expect(await collectWorkspaces(f.options)).toMatchObject({ removed: 2 });
});

// Kills: parking a quarantined tree or its lease-name remainder that cannot be measured instead of
// removing it once the attempts are spent, or crediting either a size it was never measured at.
test.each([
  ["the quarantined tree", "measureQuarantinedTree", { ...usage, removed: 2 }],
  ["the lease-name remainder", "measureWorkspaceTree", { ...usage, removed: 2 }],
] as const)("%s that cannot be measured is removed without a size", async (_name, port, total) => {
  using f = retained();
  using db = new Database(f.path);
  quarantine(db);
  f.qtrees.set(id, usage);
  const seen = unmeasurable(f, port);
  let sum = { ...zero };
  for (const wait of [...waits, 0]) {
    const pass = await collectWorkspaces(f.options);
    sum = {
      removed: sum.removed + pass.removed,
      bytes: sum.bytes + pass.bytes,
      inodes: sum.inodes + pass.inodes,
    };
    f.advance(wait);
  }
  expect(seen.calls).toBe(PURGE_ATTEMPT_CAP);
  expect(sum).toEqual(total);
  expect(f.trees.size + f.qtrees.size).toBe(0);
  expect(receipt(db, id)).toMatchObject({ state: "reaped" });
  expect(backoff(db)).toBeNull();
});
