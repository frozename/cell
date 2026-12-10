import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";

import { createNodeService } from "../src/index.js";
import { acquireInput, data } from "./control-fixtures.js";
import { temporaryDatabase } from "./fixtures.js";
import { configure, lease, ready, setup } from "./node-service-fixture.js";

function lifecycle(db: Database, id: string): unknown {
  return db.query("SELECT state, reason, cleanupPending FROM leases WHERE id = ?").get(id);
}

function events(db: Database, id: string): unknown[] {
  return db.query("SELECT kind, reason FROM events WHERE leaseId = ? ORDER BY id").all(id);
}

// Kills: unconfirmed-claimed-clean, unconfirmed-filter-none and unconfirmed-filter-all.
test.each([true, false])("restart reconciles a pending unit with listed=%s", async (listed) => {
  await using f = await setup();
  const grant = await lease(f.service, f);
  const id = grant.leaseId;
  using db = new Database(f.path);
  // Simulate a crash after the release committed but before unit teardown started.
  db.run("UPDATE leases SET state = 'released', endedAtS = ?, cleanupPending = 1 WHERE id = ?", [
    f.base.state.now,
    id,
  ]);
  const reopened = await createNodeService({
    ...f.deps,
    liveLeaseIds: () => new Set(listed ? [id] : []),
  });
  try {
    expect(data(await reopened.control.release(f.base.auth({ leaseId: id })))).toEqual({
      released: true,
    });
    await reopened.control.sweep();
    expect(lifecycle(db, id)).toMatchObject({ state: "released", cleanupPending: listed ? 1 : 0 });
    expect(events(db, id)).toEqual([
      { kind: "acquire", reason: null },
      ...(listed ? [] : [{ kind: "cleaned", reason: null }]),
    ]);
    expect(f.controls.cleanups).toEqual([]);
  } finally {
    await reopened.close();
  }
});

// Kills: unconfirmed-sql-pending-only and treating an absent startup lister as proof.
test.each([true, false])("restart reserves an active orphan with lister=%s", async (listed) => {
  await using f = await setup();
  const grant = await lease(f.service, f);
  const id = grant.leaseId;
  await ready(f.service, grant);
  using db = new Database(f.path);
  expect(lifecycle(db, id)).toMatchObject({ state: "active", cleanupPending: 0 });
  const { liveLeaseIds: _lister, ...deps } = f.deps;
  const reopened = await createNodeService(
    listed ? { ...deps, liveLeaseIds: (): ReadonlySet<string> => new Set([id]) } : deps,
  );
  try {
    expect(lifecycle(db, id)).toMatchObject({ state: "active", cleanupPending: 0 });
    expect(data(await reopened.control.release(f.base.auth({ leaseId: id })))).toEqual({
      released: true,
    });
    await reopened.control.sweep();
    expect(lifecycle(db, id)).toMatchObject({ state: "released", cleanupPending: 1 });
    expect(events(db, id)).toEqual([
      { kind: "acquire", reason: null },
      { kind: "release", reason: null },
    ]);
    expect(f.controls.cleanups).toEqual([]);
  } finally {
    await reopened.close();
  }
});

// Kills: writing each proven stop in its own transaction or committing an end before its cleanup event.
test("shutdown records every proven stop and its events in one transaction", async () => {
  using database = temporaryDatabase();
  const f = configure(database.path);
  f.deps.admission.poolTotals.slots = 2;
  let slot = 0;
  f.deps.admission.selectSlot = (): string => String(++slot);
  const service = await createNodeService(f.deps);
  try {
    const first = await lease(service, f);
    const second = await lease(service, f, { ...acquireInput, client: "other" });
    using db = new Database(database.path);
    db.run(`CREATE TRIGGER fail_second_cleanup BEFORE INSERT ON events
      WHEN NEW.kind = 'cleaned' AND EXISTS (SELECT 1 FROM events WHERE kind = 'cleaned')
      BEGIN SELECT RAISE(ABORT, 'second cleanup failed'); END`);
    const failure = await service.close().catch((error: unknown) => error);
    expect(failure).toMatchObject({ message: "second cleanup failed" });
    expect(f.controls.cleanups.toSorted()).toEqual([first.leaseId, second.leaseId].toSorted());
    for (const { leaseId } of [first, second]) {
      expect(lifecycle(db, leaseId)).toEqual({ state: "active", reason: null, cleanupPending: 0 });
      expect(events(db, leaseId)).toEqual([{ kind: "acquire", reason: null }]);
    }
  } finally {
    await service.close().catch(() => undefined);
  }
});

// Kills: shutdown discarding teardown proof, marking failed teardown clean, or omitting the expiry outbox event.
test.each([true, false])("shutdown persists unit teardown with proof=%s", async (proven) => {
  await using f = await setup();
  const grant = await lease(f.service, f);
  const id = grant.leaseId;
  await ready(f.service, grant);
  f.controls.failCleanup = !proven;
  await f.service.close();
  using db = new Database(f.path);
  const { liveLeaseIds: _lister, ...deps } = f.deps;
  const reopened = await createNodeService(deps);
  try {
    await reopened.control.sweep();
    expect(f.controls.cleanups).toEqual([id]);
    if (proven) {
      expect(lifecycle(db, id)).toEqual({
        state: "expired",
        reason: "unit_missing",
        cleanupPending: 0,
      });
      expect(events(db, id)).toEqual([
        { kind: "acquire", reason: null },
        { kind: "expire", reason: "unit_missing" },
        { kind: "cleaned", reason: null },
      ]);
      expect((await lease(reopened, f)).leaseId).not.toBe(id);
    } else {
      expect(lifecycle(db, id)).toEqual({ state: "released", reason: null, cleanupPending: 1 });
      expect(events(db, id)).toEqual([
        { kind: "acquire", reason: null },
        { kind: "release", reason: null },
        { kind: "retire", reason: "Lease cleanup could not be proven" },
      ]);
    }
  } finally {
    await reopened.close();
  }
});
