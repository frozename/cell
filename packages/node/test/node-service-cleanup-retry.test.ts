import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";

import { acquireInput, data } from "./control-fixtures.js";
import { lease, ready, setup } from "./node-service-fixture.js";

function pending(db: Database, id: string): unknown {
  return db.query("SELECT state, cleanupPending FROM leases WHERE id = ?").get(id);
}

function retirements(db: Database): unknown[] {
  return db.query("SELECT reason FROM retired").all();
}

// Kills: answering later sweeps from the first failed removal instead of asking the backend again,
// asking again once the removal is proven, or returning the slot to service after it.
test("sweeps retry a failed unit removal until it is proven and keep the slot retired", async () => {
  await using f = await setup();
  const grant = await lease(f.service, f);
  const id = grant.leaseId;
  await ready(f.service, grant);
  using db = new Database(f.path);
  f.controls.failCleanup = true;
  expect(data(await f.service.control.release(f.base.auth({ leaseId: id })))).toEqual({
    released: true,
  });
  await f.service.control.sweep();
  expect(f.controls.cleanups).toEqual([id, id]);
  expect(pending(db, id)).toEqual({ state: "released", cleanupPending: 1 });
  f.controls.failCleanup = false;
  await Promise.all([f.service.control.sweep(), f.service.control.sweep()]);
  expect(f.controls.cleanups).toEqual([id, id, id]);
  expect(pending(db, id)).toEqual({ state: "released", cleanupPending: 0 });
  await f.service.control.sweep();
  expect(f.controls.cleanups).toEqual([id, id, id]);
  expect(retirements(db)).toEqual([{ reason: "Lease cleanup could not be proven" }]);
});

// Kills: closing the node without another attempt at a removal that an earlier attempt failed.
test("node close retries a failed unit removal and records its proof", async () => {
  await using f = await setup();
  const grant = await lease(f.service, f);
  const id = grant.leaseId;
  await ready(f.service, grant);
  using db = new Database(f.path);
  f.controls.failCleanup = true;
  await f.service.control.release(f.base.auth({ leaseId: id }));
  expect(f.controls.cleanups).toEqual([id]);
  f.controls.failCleanup = false;
  await f.service.close();
  expect(f.controls.cleanups).toEqual([id, id]);
  expect(pending(db, id)).toEqual({ state: "released", cleanupPending: 0 });
  expect(retirements(db)).toEqual([{ reason: "Lease cleanup could not be proven" }]);
});

// Kills: leaving the unit of a failed creation to the process's end instead of asking the backend
// again on later sweeps and on close, or clearing the pending cleanup before it is proven.
test.each(["sweep", "close"] as const)(
  "%s retries the removal a failed creation left unproven",
  async (retry) => {
    await using f = await setup();
    Object.assign(f.controls, { failCreate: true, removableCreate: true, failCleanup: true });
    await f.service.control.acquire(f.base.auth(acquireInput));
    const [failed] = data(await f.service.control.list(f.base.auth({})));
    if (failed === undefined) throw new Error("missing failed grant");
    const id = failed.leaseId;
    using db = new Database(f.path);
    await f.service.control.sweep();
    const attempts = f.controls.cleanups.length;
    expect(attempts).toBeGreaterThan(0);
    expect(pending(db, id)).toEqual({ state: "released", cleanupPending: 1 });
    f.controls.failCleanup = false;
    await (retry === "sweep" ? f.service.control.sweep() : f.service.close());
    expect(f.controls.cleanups).toHaveLength(attempts + 1);
    expect(pending(db, id)).toEqual({ state: "released", cleanupPending: 0 });
    expect(retirements(db)).toEqual([{ reason: "Lease creation cleanup could not be proven" }]);
  },
);
