import { Database } from "bun:sqlite";
import { expect, spyOn, test } from "bun:test";

import type { ControlUnits } from "../src/index.js";

import { LeaseStore } from "../src/lease-store.js";
import { acquire, acquireInput, data, internal, setup } from "./control-fixtures.js";

function busyError(db: Database, path: string): unknown {
  using writer = new Database(path);
  db.run("BEGIN IMMEDIATE");
  try {
    writer.run("BEGIN IMMEDIATE");
    throw new Error("Expected a busy SQLite writer");
  } catch (error) {
    expect(error).toMatchObject({ code: "SQLITE_BUSY" });
    return error;
  } finally {
    db.run("ROLLBACK");
  }
}

// Kills: letting a rejected unit start skip termination and leave cleanup pending.
test("a rejected start still rolls back and terminates", async () => {
  await using f = setup(({ deps, started }) => {
    deps.units.start = ({ leaseId }): ReturnType<ControlUnits["start"]> => {
      started.push(leaseId);
      return Promise.reject(new Error("start failed"));
    };
  });
  expect(await f.plane.acquire(f.auth(acquireInput))).toEqual(internal);
  expect(f.started).toHaveLength(1);
  expect(f.terminated).toEqual(f.started.map((id) => [id, "released"]));
  using db = new Database(f.path);
  expect(db.query("SELECT state, cleanupPending FROM leases").all()).toEqual([
    { state: "released", cleanupPending: 0 },
  ]);
  expect(db.query("SELECT kind FROM events ORDER BY id").all()).toEqual([
    { kind: "acquire" },
    { kind: "release" },
    { kind: "cleaned" },
  ]);
});

// Kills: dropping retryBusy around the grant write.
test("a transient busy verb binding still confirms the acquire", async () => {
  await using f = setup();
  using db = new Database(f.path);
  const busy = busyError(db, f.path);
  const bind = spyOn(LeaseStore.prototype, "bindExecVerbs").mockImplementationOnce(() => {
    throw busy;
  });
  try {
    expect(await f.plane.acquire(f.auth(acquireInput))).toMatchObject({
      ok: true,
      data: { ok: true },
    });
    expect(bind).toHaveBeenCalledTimes(2);
    expect(f.terminated).toEqual([]);
  } finally {
    bind.mockRestore();
  }
});

// Kills: abandoning rollback on its first SQLITE_BUSY instead of retrying the release.
test("a transient busy rollback leaves no active lease or unit", async () => {
  await using f = setup(({ deps }) => {
    deps.sshEndpoint = (): never => {
      throw new Error("endpoint unavailable");
    };
  });
  using db = new Database(f.path);
  const busy = busyError(db, f.path);
  const release = spyOn(LeaseStore.prototype, "release").mockImplementationOnce(() => {
    throw busy;
  });
  try {
    expect(await f.plane.acquire(f.auth(acquireInput))).toEqual(internal);
    expect(release).toHaveBeenCalledTimes(2);
  } finally {
    release.mockRestore();
  }
  expect(db.query("SELECT state, cleanupPending FROM leases").all()).toEqual([
    { state: "released", cleanupPending: 0 },
  ]);
  expect(f.started).toHaveLength(1);
  expect(f.terminated).toEqual(f.started.map((id) => [id, "released"]));
});

// Kills: skipping direct termination or its diagnostic after rollback fails, or not sweeping unconfirmed grants at grace.
test("failed durable rollback stops the unit immediately and sweep recovers the row", async () => {
  const diagnostics: unknown[] = [];
  await using f = setup(({ deps, terminated }) => {
    deps.unconfirmedGraceS = 3;
    deps.onDiagnostic = (diagnostic): void => {
      diagnostics.push(diagnostic);
    };
    deps.sshEndpoint = (): never => {
      throw new Error("endpoint unavailable");
    };
    deps.units.terminate = (id, reason): ReturnType<ControlUnits["terminate"]> => {
      terminated.push([id, reason]);
      return Promise.resolve({ cleaned: terminated.length > 1 });
    };
  });
  using db = new Database(f.path);
  const busy = busyError(db, f.path);
  const release = spyOn(LeaseStore.prototype, "release").mockImplementation(() => {
    throw busy;
  });
  try {
    expect(await f.plane.acquire(f.auth(acquireInput))).toEqual(internal);
    expect(release).toHaveBeenCalledTimes(3);
  } finally {
    release.mockRestore();
  }
  expect(f.started).toHaveLength(1);
  expect(f.terminated).toEqual(f.started.map((id) => [id, "released"]));
  expect(diagnostics).toEqual([{ kind: "acquire-rollback-failed", leaseId: f.started[0] }]);
  const rows = db.query("SELECT state, cleanupPending FROM leases");
  f.state.now += 2;
  await f.plane.sweep();
  expect(rows.all()).toEqual([{ state: "active", cleanupPending: 0 }]);
  expect(f.terminated).toHaveLength(1);
  f.state.now++;
  await f.plane.sweep();
  expect(rows.all()).toEqual([{ state: "released", cleanupPending: 0 }]);
  const stopped = f.started.map<[string, string]>((id) => [id, "released"]);
  expect(f.terminated).toEqual([...stopped, ...stopped]);
  expect(db.query("SELECT kind FROM events ORDER BY id").all()).toEqual([
    { kind: "acquire" },
    { kind: "release" },
    { kind: "cleaned" },
  ]);
});

// Kills: dropping the pending cleanup promises from the sweep completion barrier, or dropping the retries.
test("sweep awaits retry of an unconfirmed termination and records cleanup", async () => {
  const retry = Promise.withResolvers<{ cleaned: true }>();
  await using f = setup(({ deps, terminated }) => {
    deps.units.terminate = (id, reason): ReturnType<ControlUnits["terminate"]> => {
      terminated.push([id, reason]);
      return terminated.length === 1 ? Promise.resolve({ cleaned: false }) : retry.promise;
    };
  });
  const { leaseId } = await acquire(f);
  data(await f.plane.release(f.auth({ leaseId })));
  using db = new Database(f.path);
  const read = db.query("SELECT cleanupPending FROM leases");
  expect(read.get()).toEqual({ cleanupPending: 1 });
  let settled = false;
  const sweeping = f.plane.sweep().then(() => {
    settled = true;
  });
  try {
    await Bun.sleep(0);
    expect(f.terminated).toEqual([
      [leaseId, "released"],
      [leaseId, "released"],
    ]);
    expect(settled).toBe(false);
  } finally {
    retry.resolve({ cleaned: true });
  }
  await sweeping;
  expect(read.get()).toEqual({ cleanupPending: 0 });
});

// Kills: treating a confirmed grant as abandoned merely because it passed the startup grace period.
test("sweep does not release a confirmed grant at the grace deadline", async () => {
  await using f = setup(({ deps }) => {
    deps.unconfirmedGraceS = 3;
  });
  await acquire(f);
  f.state.now += 3;
  await f.plane.sweep();
  expect(data(await f.plane.list(f.auth({})))).toMatchObject([{ state: "active" }]);
  expect(f.terminated).toEqual([]);
});
