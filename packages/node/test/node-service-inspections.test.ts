import type { WorkspaceRevalidation } from "@cell/executor";

import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";

import type { NodeServiceDependencies } from "../src/index.js";

import { settles } from "./content-fixture.js";
import { acquireInput } from "./control-fixtures.js";
import { FakeDependencyPreparer } from "./dependency-fakes.js";
import { exchange, lease, ready, run } from "./node-service-fixture.js";
import {
  type Fixture,
  leaseRow,
  manifest,
  release,
  reuseService,
  shared,
} from "./reuse-fixture.js";

const { imageDigest } = new FakeDependencyPreparer().platform;

/** One inspection at a time for a client, and room for several leases. */
function bounded(deps: NodeServiceDependencies): Partial<NodeServiceDependencies> {
  let slots = 0;
  return {
    maxInspectionsPerClient: 1,
    admission: {
      ...deps.admission,
      activeLeaseLimit: 8,
      poolTotals: { memGiB: 10, cpuQuotaPct: 100, slots: 8 },
      selectSlot: (): string => `slot-${String(++slots)}`,
    },
    checkCache: { mode: "shadow", maxEntries: 8, maxBytes: 1 << 16 },
    hostReport: () => ({ ...deps.hostReport(), arch: "amd64" }),
    runtimeOptions: () => ({ image: `registry.example.org/check@${imageDigest}` }),
  };
}

type Grant = Awaited<ReturnType<typeof lease>>;
const plan = (f: Fixture, grant: Grant, client?: string): ReturnType<typeof exchange> =>
  exchange(f.service, grant, "sync-plan", { manifest: [] }, undefined, client);

interface Holding {
  /** Inspections that have started, held or not. */
  readonly started: () => number;
  /** Lets the inspections that are held, and all later ones, go on. */
  readonly letGo: () => void;
}

/** Holds every inspection from now on. */
function hold(f: Fixture): Holding {
  const gate = Promise.withResolvers<undefined>();
  let started = 0;
  f.controls.onInspect = async (): Promise<void> => {
    started += 1;
    await gate.promise;
  };
  return {
    started: () => started,
    letGo: (): void => {
      gate.resolve(undefined);
    },
  };
}

function activeLeases(path: string): string[] {
  using db = new Database(path);
  const rows = db.query<{ id: string }, []>("SELECT id FROM leases WHERE state = 'active'").all();
  return rows.map(({ id }) => id);
}

/** Retains a workspace, holds a plan's inspection in the only slot, and counts revalidations. */
async function donorAndHeldPlan(f: Fixture): Promise<{
  readonly donorId: string;
  readonly planningId: string;
  readonly planned: ReturnType<typeof exchange>;
  readonly holding: Holding;
  readonly revalidated: () => number;
}> {
  let revalidated = 0;
  f.controls.revalidate = (): Promise<WorkspaceRevalidation> => {
    revalidated += 1;
    return Promise.resolve({ verdict: "clean", manifest });
  };
  const planning = await lease(f.service, f, shared({ requirements: { repoKey: "repo-2" } }));
  await plan(f, planning);
  await ready(f.service, planning);
  await run(f.service, planning, "ran");
  const { leaseId: donorId } = await lease(f.service, f, shared());
  await release(f, donorId);
  const holding = hold(f);
  const planned = plan(f, planning);
  expect(await settles(() => holding.started() === 1)).toBe(true);
  const { leaseId: planningId } = planning;
  return { donorId, planningId, planned, holding, revalidated: () => revalidated };
}

/** A lease whose next plan has to inspect its workspace, because a command ran in it. */
async function used(f: Fixture, client = "client"): Promise<Grant> {
  const grant = await lease(f.service, f, { ...acquireInput, client });
  expect((await plan(f, grant, client)).sshExit).toBe(0);
  return grant;
}

// Kills: planning without the configured bound; counting clients together; or a plan that goes on
// waiting, or inspects, after its lease has ended.
test("a client's plans wait for each other's inspections and end with their lease", async () => {
  await using f = await reuseService("off", bounded);
  const grants = [await used(f), await used(f), await used(f)] as const;
  for (const grant of grants) {
    await ready(f.service, grant);
    await run(f.service, grant, "ran");
  }
  const other = await lease(f.service, f, { ...acquireInput, client: "other" });
  const holding = hold(f);
  const first = plan(f, grants[0]);
  expect(await settles(() => holding.started() === 1)).toBe(true);
  const second = plan(f, grants[1]);
  const third = plan(f, grants[2]);
  // Another client is served meanwhile.
  expect((await plan(f, other, "other")).sshExit).toBe(0);
  expect(holding.started()).toBe(1);
  await release(f, grants[1].leaseId);
  expect((await second).stderr).toStartWith("@@SANDBOX-ERR lease_invalid ");
  expect(holding.started()).toBe(1);
  holding.letGo();
  expect((await first).sshExit).toBe(0);
  expect((await third).sshExit).toBe(0);
  expect(holding.started()).toBe(2);
});

// Kills: a shadowed check that inspects its workspace outside the bound.
test("the inspection of a shadowed check waits for its client's others", async () => {
  await using f = await reuseService("off", bounded);
  f.controls.dependencies = new FakeDependencyPreparer();
  const planning = await used(f);
  await ready(f.service, planning);
  await run(f.service, planning, "ran");
  const checking = await lease(f.service, f);
  await ready(f.service, checking);
  const before = f.controls.completeInspections;
  const holding = hold(f);
  const planned = plan(f, planning);
  expect(await settles(() => holding.started() === 1)).toBe(true);
  const checked = run(f.service, checking, "checked");
  await Bun.sleep(20);
  expect(f.controls.completeInspections).toBe(before);
  holding.letGo();
  expect((await planned).sshExit).toBe(0);
  await checked;
  expect(f.controls.completeInspections).toBe(before + 1);
});

// Kills: revalidating a retained workspace outside the bound; or a lease that goes on waiting after
// it has ended, or that marks the workspace it never inspected as suspect.
test("the revalidation of a retained workspace waits, and an ended lease leaves it", async () => {
  await using f = await reuseService("on", bounded);
  const { donorId, planningId, planned, holding, revalidated } = await donorAndHeldPlan(f);
  const ended = f.service.control.acquire(f.base.auth(shared()));
  const waiting = (): string[] => activeLeases(f.path).filter((id) => id !== planningId);
  expect(await settles(() => waiting().length === 1)).toBe(true);
  await Bun.sleep(20);
  for (const id of waiting()) await release(f, id);
  await ended;
  expect(revalidated()).toBe(0);
  expect(leaseRow(f.path, donorId)).toMatchObject({ tainted: null, movedTo: null });

  const adopting = lease(f.service, f, shared());
  await Bun.sleep(20);
  expect(revalidated()).toBe(0);
  holding.letGo();
  expect((await planned).sshExit).toBe(0);
  const grant = await adopting;
  expect(revalidated()).toBe(1);
  expect(f.controls.adoptions.map(([, adopter]) => adopter)).toEqual([grant.leaseId]);
});

// Kills: an acquire that waits for an inspection until its grant, which nothing has bound yet, is due
// for release; or that takes the retained workspace it gave up for suspect.
test("an acquire stops waiting for an inspection in time to start with a fresh workspace", async () => {
  await using f = await reuseService("on", (deps) => ({ ...bounded(deps), unconfirmedGraceS: 2 }));
  const { donorId, planned, holding, revalidated } = await donorAndHeldPlan(f);
  const started = performance.now();
  const grant = await lease(f.service, f, shared());
  expect(performance.now() - started).toBeLessThan(1500);
  expect(revalidated()).toBe(0);
  expect(f.events.at(-1)).toMatchObject({ outcome: "fallback-fresh", donorId });
  expect(leaseRow(f.path, donorId)).toMatchObject({ tainted: null, movedTo: null });
  await f.service.control.sweep();
  expect(activeLeases(f.path)).toContain(grant.leaseId);
  holding.letGo();
  expect((await planned).sshExit).toBe(0);
});

// Kills: a closing service that waits for the inspection a starting lease is queued behind.
test("closing the service ends the waits of leases that are starting", async () => {
  await using f = await reuseService("on", bounded);
  const { planningId, planned, holding, revalidated } = await donorAndHeldPlan(f);
  const starting = f.service.control.acquire(f.base.auth(shared()));
  expect(await settles(() => activeLeases(f.path).some((id) => id !== planningId))).toBe(true);
  await Bun.sleep(20);
  const closed = f.service.close();
  await starting;
  expect(revalidated()).toBe(0);
  holding.letGo();
  await planned;
  await closed;
  expect(revalidated()).toBe(0);
});
