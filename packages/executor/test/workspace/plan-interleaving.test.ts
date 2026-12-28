import type { ManifestEntry, SyncPlanResponse } from "@cell/contract";

import {
  type ContentBlob,
  type ContentPin,
  type LeaseState,
  SyncReject,
  SyncUnavailable,
  type WorkspaceContentStore,
  WorkspaceSync,
} from "@cell/executor";
import { expect, test } from "bun:test";
import { createHash } from "node:crypto";

import { turnsDuring } from "./turns.js";

const lease = "lease";
const digest = (index: number): string => createHash("sha256").update(String(index)).digest("hex");

const failure = (work: Promise<unknown>): Promise<unknown> =>
  work.then(
    () => undefined,
    (error: unknown) => error,
  );

/** Enough files for a plan to yield in each of its phases and to pin blobs in several batches. */
const files = Array.from({ length: 2500 }, (_, index): ManifestEntry => {
  return {
    path: `f${String(index)}`,
    type: "file",
    size: 1,
    mtime: 0,
    mode: 0o644,
    sha256: digest(index),
  };
});
const changed = files.map((entry) => ({ ...entry, mtime: 1 }));
const paths = files.map(({ path }) => path).toSorted();

/** What the workspace calls, for a test that has to act at that moment. */
interface Hooks {
  /** Pins nothing if it throws. */
  readonly pin?: (f: Fixture) => void;
  readonly release?: (f: Fixture) => void;
  readonly nextId?: (f: Fixture) => string;
  readonly read?: () => Promise<Uint8Array>;
}

interface Fixture {
  readonly sync: WorkspaceSync;
  readonly state: { state: LeaseState["state"]; expiresAt: number };
  /** Pins that are held, by the number of blobs asked for. */
  readonly pinned: Set<readonly ContentBlob[]>;
  readonly plan: (
    desired: ManifestEntry[],
    inspected?: ManifestEntry[],
  ) => Promise<SyncPlanResponse>;
  readonly apply: (planId: string) => Promise<unknown>;
  readonly pins: () => number;
}

function fixture(held: (blob: ContentBlob) => boolean = () => true, hooks: Hooks = {}): Fixture {
  let id = 0;
  let pins = 0;
  const state: Fixture["state"] = { state: "active", expiresAt: 100 };
  const pinned = new Set<readonly ContentBlob[]>();
  const content: WorkspaceContentStore = {
    pin(blobs): ContentPin {
      pins += 1;
      hooks.pin?.(f);
      pinned.add(blobs);
      return {
        held: new Set(blobs.filter(held).map(({ sha256 }) => sha256)),
        read: () => hooks.read?.() ?? Promise.reject(new Error("not read here")),
        release: (): void => {
          pinned.delete(blobs);
          hooks.release?.(f);
        },
      };
    },
    ingest: () => Promise.resolve({ release: () => Promise.resolve() }),
    retain: () => Promise.resolve(),
    busy: () => () => undefined,
  };
  const sync = WorkspaceSync.restore(
    { manifest: [], ready: true },
    {
      now: () => 0,
      nextId: () => hooks.nextId?.(f) ?? `plan-${String(++id)}`,
      applier: {
        removeEntries: () => Promise.resolve(),
        installEntries: () => Promise.resolve(),
      },
      publish: () => Promise.resolve({ commit: () => true }),
      content,
    },
  );
  const leaseState = (): LeaseState => state;
  const f: Fixture = {
    sync,
    state,
    pinned,
    pins: () => pins,
    plan: (desired, inspected) => sync.plan(lease, leaseState, desired, inspected),
    apply: (planId) =>
      sync.apply(lease, leaseState, new AbortController().signal, planId, 0, {
        read: () => Promise.resolve({ bytes: 0, entries: [] }),
      }),
  };
  return f;
}

interface Run {
  readonly f: Fixture;
  readonly outcome: unknown;
  /** Turns the plan took after the event. */
  readonly after: number;
}

/**
 * Plans once for every turn of the event loop the plan yields, with `event` in that turn, so that
 * the event comes in at each yield there is.
 */
async function atEachYield(
  event: (f: Fixture) => void,
  start = (): Fixture | Promise<Fixture> => fixture(),
): Promise<Run[]> {
  const runs: Run[] = [];
  let during = true;
  for (let at = 1; during; at += 1) {
    const f = await start();
    during = false;
    const { outcome, turns } = await turnsDuring(
      () => f.plan(files, changed),
      (turn) => {
        if (turn !== at) return;
        during = true;
        event(f);
      },
    );
    runs.push({ f, outcome, after: turns - at });
  }
  // The last run ended before its event.
  return runs.slice(0, -1);
}

// Kills: losing or pinning a blob twice where batches meet, or keeping a pin nothing refers to.
test("a plan pins its files in batches and releases them with the plan", async () => {
  const f = fixture();
  expect(await f.plan(files)).toEqual({ planId: "plan-1", need: [], remove: [] });
  expect(f.pins()).toBe(3);
  const asked = [...f.pinned].flat().map(({ sha256 }) => sha256);
  expect(asked.toSorted()).toEqual(files.map((_, index) => digest(index)).toSorted());
  expect(await f.plan(files)).toEqual({ planId: "plan-2", need: [], remove: [] });
  expect(f.pins()).toBe(6);
  expect(f.pinned.size).toBe(3);
  f.sync.invalidate(lease);
  // The first batch goes at once and each of the others after a turn of the event loop.
  expect(f.pinned.size).toBe(2);
  for (let turn = 0; turn < 4; turn += 1) await new Promise(setImmediate);
  expect(f.pinned.size).toBe(0);
  const none = fixture(() => false);
  expect(await none.plan(files)).toEqual({ planId: "plan-1", need: paths, remove: [] });
  expect(none.pinned.size).toBe(0);
});

// Kills: keeping the pins of earlier batches, or failing the plan, when the store fails on a later
// one, or going on to pin the batches after it.
test.each([1, 2, 3])("a store that fails on batch %i leaves nothing pinned", async (failing) => {
  let released = 0;
  const f = fixture(() => true, {
    pin(f) {
      if (f.pins() === failing) throw new Error("store unavailable");
    },
    release() {
      released += 1;
    },
  });
  expect(await f.plan(files)).toEqual({ planId: "plan-1", need: paths, remove: [] });
  expect(f.pins()).toBe(failing);
  expect(released).toBe(failing - 1);
  expect(f.pinned.size).toBe(0);
  // Once the store works again, the next plan is supplied from it.
  expect(await f.plan(files)).toEqual({ planId: "plan-2", need: [], remove: [] });
  expect(f.pinned.size).toBe(3);
});

// Kills: issuing a plan, or keeping what it pinned, when its lease ends at any of its yields, going
// on with the work past the next one, or reporting another reason than how the lease ended.
test.each([
  ["released", "lease_invalid"],
  ["expired", "lease_invalid"],
  ["preempted", "preempted"],
] as const)("a lease that is %s at any yield of a plan ends the plan", async (state, code) => {
  const runs = await atEachYield((f) => {
    f.state.state = state;
  });
  expect(runs.length).toBeGreaterThan(20);
  for (const { f, outcome, after } of runs) {
    expect(outcome).toHaveProperty("code", code);
    // Each of the three batches it may have pinned is released in a turn of its own.
    expect(after).toBeLessThan(6);
    expect(f.pinned.size).toBe(0);
    expect(f.sync.hasPlan(lease, "plan-1")).toBe(false);
  }
});

// Kills: issuing a plan, answering with it or naming another reason when the lease ends after the
// last yield: while the store pins, while a replaced plan is released, or with another failure.
test("a lease that ends without a yield after it still ends the plan", async () => {
  const end = (f: Fixture): void => {
    f.state.state = "released";
  };
  const few = files.slice(0, 3);
  const pinning = fixture(() => true, { pin: end });
  expect(await failure(pinning.plan(few))).toHaveProperty("code", "lease_invalid");
  expect(pinning.pinned.size).toBe(0);
  expect(pinning.sync.hasPlan(lease, "plan-1")).toBe(false);
  const releasing = fixture(() => true, { release: end });
  await releasing.plan(few);
  expect(await failure(releasing.plan(few))).toHaveProperty("code", "lease_invalid");
  const naming = fixture(() => true, {
    nextId(f) {
      if (f.sync.hasPlan(lease, "same")) end(f);
      return "same";
    },
  });
  await naming.plan(few);
  expect(await failure(naming.plan(few))).toHaveProperty("code", "lease_invalid");
});

// Kills: planning while an apply holds the workspace but has not changed it yet.
test("a plan is refused while an apply reads its supplied files", async () => {
  const reading = Promise.withResolvers<undefined>();
  const blob = Promise.withResolvers<Uint8Array>();
  const f = fixture(() => true, {
    read() {
      reading.resolve(undefined);
      return blob.promise;
    },
  });
  const few = files.slice(0, 3);
  await f.plan(few);
  const apply = failure(f.apply("plan-1"));
  await reading.promise;
  expect(await failure(f.plan(few))).toBeInstanceOf(SyncUnavailable);
  blob.reject(new Error("store unavailable"));
  expect(await apply).toBeInstanceOf(SyncUnavailable);
  expect(await f.plan(few)).toMatchObject({ need: [] });
});

// Kills: issuing a plan for a generation of the workspace that has ended, or readiness that comes
// back with it.
test("an invalidation at any yield of a plan makes it unavailable", async () => {
  const runs = await atEachYield((f) => {
    f.sync.invalidate(lease);
  });
  expect(runs.length).toBeGreaterThan(20);
  for (const { f, outcome } of runs) {
    expect(outcome).toBeInstanceOf(SyncUnavailable);
    expect(f.pinned.size).toBe(0);
    expect(f.sync.hasPlan(lease, "plan-1")).toBe(false);
    expect(f.sync.isReady()).toBe(false);
    expect(f.sync.requiresInspection()).toBe(true);
  }
});

// Kills: issuing a plan while an apply holds the workspace or against the snapshot from before it,
// or an apply that goes on with a plan another has replaced.
test("an apply at any yield of a plan excludes the plan or is refused", async () => {
  const applies: Promise<unknown>[] = [];
  const runs = await atEachYield(
    (f) => {
      applies.push(f.apply("plan-1").catch((error: unknown) => error));
    },
    async () => {
      const f = fixture();
      await f.plan([]);
      return f;
    },
  );
  expect(runs.length).toBeGreaterThan(20);
  for (const [index, { f, outcome }] of runs.entries()) {
    const applied = await applies[index];
    if (applied instanceof Error) {
      expect(applied).toBeInstanceOf(SyncReject);
      expect(outcome).toMatchObject({ planId: "plan-2" });
      expect(f.sync.hasPlan(lease, "plan-2")).toBe(true);
    } else {
      expect(applied).toEqual({ applied: 0, bytes: 0 });
      expect(outcome).toBeInstanceOf(SyncUnavailable);
      expect(f.pinned.size).toBe(0);
      expect(f.sync.isReady()).toBe(true);
    }
  }
});

// Kills: issuing a plan against an inspection that another plan has replaced, or leaving pins of a
// plan that is not the current one.
test("two plans that overlap at any yield leave one current plan", async () => {
  const others: Promise<unknown>[] = [];
  const runs = await atEachYield((f) => {
    others.push(f.plan([], files.slice(0, 700)).catch((error: unknown) => error));
  });
  expect(runs.length).toBeGreaterThan(20);
  for (const [index, { f, outcome }] of runs.entries()) {
    const other = await others[index];
    const issued = [outcome, other].filter((reply) => {
      if (reply instanceof SyncUnavailable) return false;
      const { planId } = reply as SyncPlanResponse;
      return f.sync.hasPlan(lease, planId);
    });
    expect(issued).toHaveLength(1);
    if (!(outcome instanceof Error)) expect(outcome).toMatchObject({ need: [], remove: [] });
    if (!(other instanceof Error))
      expect(other).toMatchObject({ need: [], remove: paths.filter(isEarly) });
    expect(f.pinned.size).toBe(issued[0] === outcome ? 3 : 0);
    // The next plan starts from the inspection that the current one was calculated from.
    const { remove } = await f.plan([]);
    expect(remove).toHaveLength(issued[0] === outcome ? files.length : 700);
  }
});

function isEarly(path: string): boolean {
  return Number(path.slice(1)) < 700;
}

// Kills: letting a caller change the plan an apply follows through the reply it was given.
test("a reply is a copy of the plan that is applied", async () => {
  const f = fixture(() => false);
  const reply = await f.plan(files);
  reply.need.length = 0;
  expect(await f.apply("plan-1").catch((error: unknown) => error)).toBeInstanceOf(SyncReject);
});
