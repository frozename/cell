import { ControlProceduresSchema } from "@cell/contract";
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";

import {
  type AdmissionCatalogue,
  type ControlUnits,
  createControlPlane,
  createNodeService,
} from "../src/index.js";
import { LeaseStore } from "../src/lease-store.js";
import { catalogue, selectedClass } from "./admission-fixtures.js";
import {
  acquire,
  acquireInput,
  data,
  fixture,
  internal,
  setup,
  stream,
} from "./control-fixtures.js";
import { clock, grant, limits, temporaryDatabase } from "./fixtures.js";
import { lease, setup as serviceSetup } from "./node-service-fixture.js";

const admission = {
  flavour: "linux-container",
  effectivePriority: 0,
  preemptible: true,
} as const;

function lifecycle(db: Database, id: string): unknown {
  return db.query("SELECT state, expiresAtS, cleanupPending FROM leases WHERE id = ?").get(id);
}

function kinds(db: Database, id: string): unknown[] {
  return db.query("SELECT kind, reason FROM events WHERE leaseId = ? ORDER BY id").all(id);
}

function seededPreemptible(path: string, ids: readonly string[]): ReturnType<typeof fixture> {
  const f = fixture(path);
  f.deps.liveLeaseIds = (): ReadonlySet<string> => new Set(ids);
  return f;
}

// Kills: an eligible confirmed lease left active, or the transition recorded as released or expired.
test.each(["check", "build"] as const)(
  "preempt commits a confirmed %s lease and its single event durably",
  async (kind) => {
    await using f = setup(({ deps }) => {
      if (kind === "build") {
        deps.admission.catalogue = (): AdmissionCatalogue => ({
          ...catalogue(),
          classes: [{ ...selectedClass, kind: "build", maxTtlS: 1800 }],
        });
      }
    });
    const granted = await acquire(f, { ...acquireInput, kind, preemptible: false });
    data(await f.plane.renew(f.auth({ leaseId: granted.leaseId, ttlS: 10 })));
    const tail = await stream(f);
    expect(data(await f.plane.preempt(granted.leaseId))).toEqual({
      preempted: true,
      state: "preempted",
    });
    const event = (await tail.next()).value;
    if (event === undefined) throw new Error("Missing preempt event");
    expect(event.data).toMatchObject({ type: "preempt", leaseId: granted.leaseId });
    await tail.return?.();
    expect(
      await f.plane.events({
        ...f.auth({ lastEventId: event.id }, { client: "other" }),
        signal: new AbortController().signal,
      }),
    ).toMatchObject({ ok: false, error: { code: "BAD_REQUEST" } });
    expect(f.terminated).toEqual([[granted.leaseId, "preempted"]]);
    expect(data(await f.plane.list(f.auth({})))).toMatchObject([
      {
        leaseId: granted.leaseId,
        preemptible: true,
        expiresAt: granted.expiresAt,
        state: "preempted",
      },
    ]);
    expect(data(await f.plane.renew(f.auth({ leaseId: granted.leaseId, ttlS: 10 })))).toEqual({
      ok: false,
      reason: "Expired",
    });
    expect(data(await f.plane.release(f.auth({ leaseId: granted.leaseId })))).toEqual({
      released: true,
    });
    expect(data(await f.plane.list(f.auth({})))).toMatchObject([{ state: "preempted" }]);
    using db = new Database(f.path);
    expect(kinds(db, granted.leaseId)).toEqual([
      { kind: "acquire", reason: null },
      { kind: "renew", reason: null },
      { kind: "preempt", reason: null },
      { kind: "cleaned", reason: null },
    ]);
  },
);

// Kills: a retry after a lost response emitting a second preempt event or stopping the unit again.
test("a repeated preempt reports the committed state without a second transition", async () => {
  await using f = setup();
  const granted = await acquire(f);
  expect(data(await f.plane.preempt(granted.leaseId))).toEqual({
    preempted: true,
    state: "preempted",
  });
  expect(data(await f.plane.preempt(granted.leaseId))).toEqual({
    preempted: false,
    state: "preempted",
  });
  expect(f.terminated).toEqual([[granted.leaseId, "preempted"]]);
  using db = new Database(f.path);
  expect(kinds(db, granted.leaseId)).toEqual([
    { kind: "acquire", reason: null },
    { kind: "preempt", reason: null },
    { kind: "cleaned", reason: null },
  ]);
});

// Kills: preempting a terminal-kind, unconfirmed, non-preemptible or legacy lease, or acting on a missing or malformed id.
test("ineligible and unknown leases report state without an event or a stop", async () => {
  using db = temporaryDatabase();
  const seed = new LeaseStore(db.path, clock);
  for (const row of [
    { ...grant, id: "term", kind: "terminal" as const, admission },
    { ...grant, id: "unconfirmed", slot: "s2", admission },
    { ...grant, id: "legacy", slot: "s3" },
    { ...grant, id: "pinned", slot: "s4", admission: { ...admission, preemptible: false } },
  ]) {
    expect(seed.acquire(row, limits).granted).toBe(true);
  }
  seed.bindExecVerbs("term", ["exec"]);
  seed.bindExecVerbs("pinned", ["exec"]);
  seed.close();
  using sqlite = new Database(db.path);
  sqlite.run(
    "UPDATE leases SET tag = NULL, workspaceKey = NULL, limits = NULL WHERE id = 'legacy'",
  );
  const f = seededPreemptible(db.path, ["term", "unconfirmed", "legacy", "pinned"]);
  const plane = createControlPlane(f.deps);
  try {
    for (const id of ["term", "unconfirmed", "legacy", "pinned"]) {
      expect(await plane.preempt(id)).toEqual({
        ok: true,
        data: { preempted: false, state: "active" },
      });
    }
    expect(await plane.preempt("missing-lease")).toEqual({
      ok: true,
      data: { preempted: false, state: "unknown" },
    });
    expect(await plane.preempt("bad@@id")).toEqual({
      ok: false,
      error: { code: "BAD_REQUEST", message: "Bad request" },
    });
    expect(f.terminated).toEqual([]);
    expect(sqlite.query("SELECT kind FROM events WHERE kind = 'preempt'").all()).toEqual([]);
  } finally {
    await plane.close();
  }
});

// Kills: emitting a preempt event or reporting preempted for a lease whose absolute deadline already passed.
test("a due absolute expiry wins over preempt", async () => {
  await using f = setup();
  const granted = await acquire(f);
  f.state.now = granted.expiresAt;
  expect(data(await f.plane.preempt(granted.leaseId))).toEqual({
    preempted: false,
    state: "expired",
  });
  expect(f.terminated).toEqual([[granted.leaseId, "expired"]]);
  using db = new Database(f.path);
  expect(kinds(db, granted.leaseId)).toEqual([
    { kind: "acquire", reason: null },
    { kind: "expire", reason: "absolute" },
    { kind: "cleaned", reason: null },
  ]);
});

// Kills: preferring preempt over a confirmed lease whose idle deadline already passed.
test("a due idle expiry wins over preempt", async () => {
  using db = temporaryDatabase();
  const seed = new LeaseStore(db.path, clock);
  expect(seed.acquire({ ...grant, idleTtlS: 5, admission }, limits).granted).toBe(true);
  seed.bindExecVerbs(grant.id, ["exec"]);
  seed.close();
  const f = seededPreemptible(db.path, [grant.id]);
  const plane = createControlPlane(f.deps);
  try {
    f.state.now = 105;
    expect(await plane.preempt(grant.id)).toEqual({
      ok: true,
      data: { preempted: false, state: "expired" },
    });
    expect(f.terminated).toEqual([[grant.id, "expired"]]);
    using sqlite = new Database(db.path);
    expect(kinds(sqlite, grant.id)).toEqual([
      { kind: "acquire", reason: null },
      { kind: "expire", reason: "idle" },
      { kind: "cleaned", reason: null },
    ]);
  } finally {
    await plane.close();
  }
});

// Kills: reporting a released lease as preempted or emitting a preempt event for it.
test("a released lease reports released without a preempt event", async () => {
  await using f = setup();
  const granted = await acquire(f);
  data(await f.plane.release(f.auth({ leaseId: granted.leaseId })));
  expect(data(await f.plane.preempt(granted.leaseId))).toEqual({
    preempted: false,
    state: "released",
  });
  expect(f.terminated).toEqual([[granted.leaseId, "released"]]);
  using db = new Database(f.path);
  expect(kinds(db, granted.leaseId)).toEqual([
    { kind: "acquire", reason: null },
    { kind: "release", reason: null },
    { kind: "cleaned", reason: null },
  ]);
});

// Kills: replying before the transaction commits, or freeing the reserved slot before cleanup is proven.
test("preempt commits before cleanup and sweep clears the fence", async () => {
  const fence = { proven: false };
  await using f = setup(({ deps, terminated }) => {
    deps.units.terminate = (id, reason): ReturnType<ControlUnits["terminate"]> => {
      terminated.push([id, reason]);
      return Promise.resolve({ cleaned: fence.proven });
    };
  });
  const granted = await acquire(f);
  expect(data(await f.plane.preempt(granted.leaseId))).toEqual({
    preempted: true,
    state: "preempted",
  });
  using db = new Database(f.path);
  expect(lifecycle(db, granted.leaseId)).toMatchObject({
    state: "preempted",
    cleanupPending: 1,
  });
  expect(
    data(await f.plane.acquire(f.auth({ ...acquireInput, client: "other" }, { client: "other" }))),
  ).toMatchObject({ ok: false, reason: "ConcurrencyCap" });
  fence.proven = true;
  await f.plane.sweep();
  expect(lifecycle(db, granted.leaseId)).toMatchObject({ cleanupPending: 0 });
  expect(f.terminated).toEqual([
    [granted.leaseId, "preempted"],
    [granted.leaseId, "preempted"],
  ]);
  expect(
    data(await f.plane.acquire(f.auth({ ...acquireInput, client: "other" }, { client: "other" }))),
  ).toMatchObject({ ok: true });
});

// Kills: close dropping an in-flight committed preemption, or answering calls after close.
test("close waits for an in-flight preempt and later calls fail closed", async () => {
  const hold = Promise.withResolvers<{ cleaned: boolean }>();
  await using f = setup(({ deps, terminated }) => {
    deps.units.terminate = (id, reason): ReturnType<ControlUnits["terminate"]> => {
      terminated.push([id, reason]);
      return hold.promise;
    };
  });
  const granted = await acquire(f);
  const inFlight = f.plane.preempt(granted.leaseId);
  const closing = f.plane.close();
  let closed = false;
  void closing.then(() => {
    closed = true;
  });
  await Bun.sleep(0);
  expect(closed).toBe(false);
  hold.resolve({ cleaned: true });
  expect(await inFlight).toEqual({
    ok: true,
    data: { preempted: true, state: "preempted" },
  });
  await closing;
  expect(closed).toBe(true);
  expect(await f.plane.preempt(granted.leaseId)).toEqual(internal);
});

// Kills: losing the committed preempted state across restart, or clearing the cleanup fence before inventory proves the unit gone.
test.each([true, false])(
  "restart keeps the preempted fence until inventory proves the unit gone (listed=%s)",
  async (listed) => {
    await using f = await serviceSetup();
    const granted = await lease(f.service, f);
    f.controls.failCleanup = true;
    expect(data(await f.service.control.preempt(granted.leaseId))).toEqual({
      preempted: true,
      state: "preempted",
    });
    await f.service.close();
    using db = new Database(f.path);
    expect(lifecycle(db, granted.leaseId)).toMatchObject({
      state: "preempted",
      expiresAtS: granted.expiresAt,
      cleanupPending: 1,
    });
    const reopened = await createNodeService({
      ...f.deps,
      liveLeaseIds: (): ReadonlySet<string> => new Set(listed ? [granted.leaseId] : []),
    });
    try {
      await reopened.control.sweep();
      expect(lifecycle(db, granted.leaseId)).toMatchObject({
        state: "preempted",
        expiresAtS: granted.expiresAt,
        cleanupPending: listed ? 1 : 0,
      });
      const events = kinds(db, granted.leaseId);
      expect(events.filter((event) => (event as { kind: string }).kind === "preempt")).toHaveLength(
        1,
      );
      expect(events.filter((event) => (event as { kind: string }).kind === "cleaned")).toHaveLength(
        listed ? 0 : 1,
      );
    } finally {
      await reopened.close();
    }
  },
);

// Kills: exposing preemption as a contract procedure, or dropping the in-process method from the plane.
test("preempt is an in-process method and never a contract procedure", async () => {
  const procedures = Object.keys(ControlProceduresSchema.shape);
  expect(procedures).toEqual([
    "sandbox.offer",
    "sandbox.acquire",
    "sandbox.renew",
    "sandbox.release",
    "sandbox.list",
    "sandbox.events",
    "sandbox.drain",
  ]);
  expect(procedures.some((name) => /preempt/i.test(name))).toBe(false);
  await using f = setup();
  expect("preempt" in f.plane).toBe(true);
  expect(typeof f.plane.preempt).toBe("function");
});
