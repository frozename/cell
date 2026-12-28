import { type DataPlaneVerb, decodeExecToken, RenewResponseSchema } from "@cell/contract";
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { setImmediate } from "node:timers/promises";

import { type AdmissionCatalogue, type ControlUnits, createControlPlane } from "../src/index.js";
import { LeaseStore } from "../src/lease-store.js";
import { catalogue, selectedClass } from "./admission-fixtures.js";
import { acquire, acquireInput, data, fixture, setup } from "./control-fixtures.js";
import { clock, grant, limits, temporaryDatabase } from "./fixtures.js";

// Kills: extending beyond the original cap, reusing old token bytes, changing the original verbs,
// or disclosing a foreign lease instead of returning Unknown.
test("renew replaces the token and preserves the original grant", async () => {
  await using f = setup(({ deps }) => {
    deps.admission.catalogue = (): AdmissionCatalogue => ({
      ...catalogue(),
      classes: [{ ...selectedClass, kind: "build", maxTtlS: 1800 }],
    });
  });
  const original = await acquire(f, { ...acquireInput, kind: "build", ttlS: 1800 });
  f.state.now = 150;
  const input = { leaseId: original.leaseId, ttlS: 5000 };
  expect(data(await f.plane.renew(f.auth(input, { client: "other" })))).toEqual({
    ok: false,
    reason: "Unknown",
  });
  expect(data(await f.plane.renew(f.auth({ ...input, leaseId: "unknown" })))).toEqual({
    ok: false,
    reason: "Unknown",
  });
  f.deps.execVerbs = (): DataPlaneVerb[] => ["hello", "version"];
  const renewed = data(await f.plane.renew(f.auth(input)));
  if (!renewed.ok) throw new Error("Expected renewed lease");
  expect(RenewResponseSchema.parse(renewed)).toEqual(renewed);
  expect(renewed.expiresAt).toBe(1900);
  expect(renewed.execToken).not.toBe(original.execToken);
  expect(decodeExecToken(renewed.execToken)).toMatchObject({
    iat: 150,
    exp: 1050,
    leaseId: original.leaseId,
    verbs: ["hello", "version", "exec", "run"],
  });
  expect(data(await f.plane.list(f.auth({ client: "client" })))).toMatchObject([
    { createdAt: 100, expiresAt: 1900 },
  ]);
});

// Kills: acting on an unowned lease, letting advisory outcome change behavior, or leaving tokens in list results.
test("release is opaque and idempotent, and list keeps owned terminal leases", async () => {
  await using f = setup();
  const original = await acquire(f);
  const input = { leaseId: original.leaseId, outcome: { rc: 137, stage: "run" } };
  const released = { released: true } as const;
  expect(data(await f.plane.release(f.auth(input, { client: "other" })))).toEqual(released);
  expect(data(await f.plane.release(f.auth({ leaseId: "unknown" })))).toEqual(released);
  expect(f.terminated).toEqual([]);
  expect(data(await f.plane.list(f.auth({}, { client: "other" })))).toEqual([]);
  expect(data(await f.plane.release(f.auth(input)))).toEqual(released);
  expect(data(await f.plane.release(f.auth(input)))).toEqual(released);
  expect(f.terminated).toEqual([[original.leaseId, "released"]]);
  expect(data(await f.plane.list(f.auth({})))).toEqual([
    {
      leaseId: original.leaseId,
      client: "client",
      node: "sample-node",
      class: "small",
      kind: "check",
      flavour: "linux-container",
      workspaceKey: original.workspaceKey,
      limits: original.limits,
      tag: acquireInput.tag,
      createdAt: 100,
      expiresAt: original.expiresAt,
      preemptible: true,
      state: "released",
    },
  ]);
});

// Kills: missing an expiry transition on renew or releasing the reservation before unit cleanup.
test("renew at the exclusive deadline expires and terminates the unit", async () => {
  await using f = setup();
  const original = await acquire(f);
  f.state.now = original.expiresAt;
  expect(data(await f.plane.renew(f.auth({ leaseId: original.leaseId, ttlS: 10 })))).toEqual({
    ok: false,
    reason: "Expired",
  });
  expect(f.terminated).toEqual([[original.leaseId, "expired"]]);
  expect(data(await f.plane.list(f.auth({})))).toMatchObject([{ state: "expired" }]);
});

// Kills: an ending call that throws, or whose promise is rejected, keeping the unit from being
// stopped or the lease from being cleaned until a sweep, or a rejection that nothing handles.
test.each([
  [
    "throws",
    (): void => {
      throw new Error("the embedder's call failed");
    },
  ],
  [
    "gives a rejected promise",
    async (): Promise<void> => {
      await Promise.reject(new Error("the embedder's call failed"));
    },
  ],
])("a unit is terminated although the call that announces its end %s", async (_how, ending) => {
  await using f = setup(({ deps }) => {
    deps.units.ending = ending;
  });
  const { leaseId } = await acquire(f);
  expect(data(await f.plane.release(f.auth({ leaseId })))).toEqual({ released: true });
  expect(f.terminated).toEqual([[leaseId, "released"]]);
  await f.plane.sweep();
  expect(f.terminated).toHaveLength(1);
  // The runner fails a test during which a rejection is left unhandled.
  await setImmediate();
});

// Kills: synthesizing a renderable grant for an old row missing a snapshot.
test("list omits legacy leases without a grant snapshot", async () => {
  using db = temporaryDatabase();
  const seed = new LeaseStore(db.path, clock);
  expect(seed.acquire(grant, limits).granted).toBe(true);
  seed.close();
  using sqlite = new Database(db.path);
  sqlite.run("UPDATE leases SET tag = NULL, workspaceKey = NULL, limits = NULL");
  const f = fixture(db.path);
  const plane = createControlPlane(f.deps);
  try {
    expect(data(await plane.list(f.auth({}, { client: grant.client })))).toEqual([]);
  } finally {
    await plane.close();
  }
});

// Kills: re-resolving the issued verb grant after restart or exposing a lease expiry that did not commit.
test("the original verb grant survives restart and a failed renew does not publish", async () => {
  await using f = setup();
  const original = await acquire(f, { ...acquireInput, ttlS: 10 });
  await f.plane.close();
  f.deps.liveLeaseIds = (): ReadonlySet<string> => new Set([original.leaseId]);
  f.deps.execVerbs = (): DataPlaneVerb[] => ["hello", "version"];
  f.state.now++;
  const reopened = createControlPlane(f.deps);
  try {
    using db = new Database(f.path);
    const renewal = { leaseId: original.leaseId, ttlS: 40 };
    db.run(`CREATE TRIGGER reject_renew BEFORE INSERT ON events WHEN NEW.kind = 'renew'
      BEGIN SELECT RAISE(FAIL, 'renew outbox unavailable'); END`);
    expect(await reopened.renew(f.auth(renewal))).toMatchObject({
      error: { code: "INTERNAL_SERVER_ERROR" },
    });
    expect(data(await reopened.list(f.auth({})))).toMatchObject([{ expiresAt: 110 }]);
    db.run("DROP TRIGGER reject_renew");
    const renewed = data(await reopened.renew(f.auth(renewal)));
    if (!renewed.ok) throw new Error("Expected a renewed lease");
    expect(renewed.expiresAt).toBe(141);
    expect(decodeExecToken(renewed.execToken)?.verbs).toEqual(["hello", "version", "exec", "run"]);
  } finally {
    await reopened.close();
  }
});

// Kills: ignoring preempted cleanup-pending units, or changing the recorded expiry during reconciliation.
test("sweep terminates a preempted unit without shortening its expiry", async () => {
  using db = temporaryDatabase();
  const seed = new LeaseStore(db.path, clock);
  expect(
    seed.acquire(
      {
        ...grant,
        admission: { flavour: "linux-container", effectivePriority: 0, preemptible: true },
      },
      limits,
    ).granted,
  ).toBe(true);
  expect(seed.preempt(grant.id).changed).toBe(true);
  seed.close();
  const f = fixture(db.path);
  const plane = createControlPlane(f.deps);
  try {
    await plane.sweep();
    await plane.sweep();
    expect(f.terminated).toEqual([[grant.id, "preempted"]]);
    expect(data(await plane.list(f.auth({}, { client: grant.client })))).toMatchObject([
      { leaseId: grant.id, expiresAt: 110, state: "preempted" },
    ]);
  } finally {
    await plane.close();
  }
});

// Kills: waiting for a foreign unit's start before returning Unknown.
test("foreign renewal returns Unknown while the unit start is still pending", async () => {
  const entered = Promise.withResolvers<string>();
  const start = Promise.withResolvers<{ ok: true }>();
  await using f = setup(({ deps }) => {
    deps.units.start = ({ leaseId }): ReturnType<ControlUnits["start"]> => {
      entered.resolve(leaseId);
      return start.promise;
    };
  });
  const acquiring = f.plane.acquire(f.auth(acquireInput));
  const leaseId = await entered.promise;
  const renew = f.plane.renew(f.auth({ leaseId, ttlS: 10 }, { client: "other" }));
  try {
    expect(await Promise.race([renew, Bun.sleep(0).then(() => "still waiting")])).toEqual({
      ok: true,
      data: { ok: false, reason: "Unknown" },
    });
  } finally {
    start.resolve({ ok: true });
  }
  expect(await acquiring).toMatchObject({ ok: true, data: { ok: true } });
});

// Kills: committing a proposed expiry or renew event when exec token preparation throws.
test("a mint failure leaves the original expiry and outbox untouched", async () => {
  let unavailable = false;
  let failures = 0;
  using db = temporaryDatabase();
  const id = "f".repeat(32);
  const f = fixture(db.path);
  f.deps.liveLeaseIds = (): ReadonlySet<string> => new Set([id]);
  f.deps.execVerbs = (): DataPlaneVerb[] => {
    if (unavailable) {
      failures++;
      throw new Error("grant policy unavailable");
    }
    return ["hello", "version"];
  };
  const store = new LeaseStore(db.path, clock);
  expect(store.acquire({ ...grant, id }, limits).granted).toBe(true);
  store.close();
  const plane = createControlPlane(f.deps);
  try {
    unavailable = true;
    expect(await plane.renew(f.auth({ leaseId: id, ttlS: 20 }, { client: grant.client }))).toEqual({
      ok: false,
      error: { code: "INTERNAL_SERVER_ERROR", message: "Internal error" },
    });
    expect(failures).toBe(1);
    using sqlite = new Database(db.path);
    expect(sqlite.query("SELECT expiresAtS FROM leases").get()).toEqual({ expiresAtS: 110 });
    expect(sqlite.query("SELECT kind FROM events").all()).toEqual([{ kind: "acquire" }]);
  } finally {
    await plane.close();
  }
});
