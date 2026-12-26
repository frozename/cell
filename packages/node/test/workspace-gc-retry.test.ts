import type { WorkspaceTreeUsage } from "@cell/executor";

import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";

import type { LeaseEvent } from "../src/lease-schema.js";

import { LeaseStore } from "../src/lease-store.js";
import {
  collectUnderPressure,
  collectWorkspaces,
  type CollectWorkspacesOptions,
  type WorkspaceGcDiagnostic,
} from "../src/workspace-gc.js";
import { stripFixtureV5 } from "./fixtures.js";
import {
  type Backend,
  client,
  fixture,
  type GcFixture,
  one,
  receipt,
  usage,
  zero,
} from "./workspace-gc-fixture.js";

const id = "retained";
const changedUsage = { bytes: 1024, inodes: 2 };

function retained(): GcFixture {
  const f = fixture();
  f.acquire(id);
  f.release(id);
  f.advance(10);
  f.trees.set(id, usage);
  return f;
}

function pauseMeasurement(f: GcFixture): {
  measured: Promise<undefined>;
  resume: (value: WorkspaceTreeUsage) => void;
  options: CollectWorkspacesOptions & { resolveBackend: () => Backend };
} {
  const measured = Promise.withResolvers<undefined>();
  const resume = Promise.withResolvers<WorkspaceTreeUsage>();
  const options = {
    ...f.options,
    resolveBackend: (): Backend => ({
      ...f.backend,
      measureWorkspaceTree(): Promise<WorkspaceTreeUsage> {
        measured.resolve(undefined);
        return resume.promise;
      },
    }),
  };
  return { measured: measured.promise, resume: resume.resolve, options };
}

// Kills: dropping eligibility from the final receipt recheck after measuring a claim.
test("revalidates eligibility under the write lock before removal", async () => {
  using f = retained();
  using db = new Database(f.path);
  const delayed = pauseMeasurement(f);
  const result = collectWorkspaces(delayed.options);
  await delayed.measured;
  expect(receipt(db, id)).toMatchObject({ state: "claimed" });
  db.run("UPDATE leases SET cleanupPending = 1 WHERE id = ?", [id]);
  delayed.resume(usage);
  expect(await result).toEqual(zero);
  expect(receipt(db, id)).toEqual({ state: "claimed", bytes: null, inodes: null });
  expect(f.removals).toEqual([]);
  expect(f.reap()).toEqual([]);
});

// Kills: replacing the durable removing counts with another collector's late measurement.
test("an in-flight measurement cannot overwrite the counts reserved by another collector", async () => {
  using f = retained();
  using db = new Database(f.path);
  const delayed = pauseMeasurement(f);
  const retryStarted = Promise.withResolvers<undefined>();
  const resumeRetry = Promise.withResolvers<undefined>();
  const firstEvents: LeaseEvent[] = [];
  const secondEvents: LeaseEvent[] = [];
  const first = collectWorkspaces({
    ...delayed.options,
    onEvent: (event: LeaseEvent) => firstEvents.push(event),
    resolveBackend: () => ({
      ...delayed.options.resolveBackend(),
      async removeWorkspaceTree(leaseId: string): Promise<void> {
        retryStarted.resolve(undefined);
        await resumeRetry.promise;
        await f.backend.removeWorkspaceTree(leaseId);
      },
    }),
  });
  await delayed.measured;
  const secondStarted = Promise.withResolvers<undefined>();
  const resumeSecond = Promise.withResolvers<undefined>();
  const secondStore = new LeaseStore(f.path, () => f.now);
  try {
    const second = collectWorkspaces({
      ...f.options,
      onEvent: (event: LeaseEvent) => secondEvents.push(event),
      store: secondStore,
      resolveBackend: () => ({
        ...f.backend,
        async removeWorkspaceTree(leaseId: string): Promise<void> {
          secondStarted.resolve(undefined);
          await resumeSecond.promise;
          await f.backend.removeWorkspaceTree(leaseId);
        },
      }),
    });
    await secondStarted.promise;
    delayed.resume(changedUsage);
    await retryStarted.promise;
    resumeSecond.resolve(undefined);
    const secondReply = await second;
    resumeRetry.resolve(undefined);
    expect(await first).toEqual(zero);
    expect(secondReply).toEqual(one);
    expect(receipt(db, id)).toEqual({ state: "reaped", ...usage });
    expect(f.reap()).toHaveLength(1);
    expect(secondEvents).toEqual(f.reap());
    expect(firstEvents).toEqual([]);
  } finally {
    resumeRetry.resolve(undefined);
    resumeSecond.resolve(undefined);
    secondStore.close();
  }
});

// Kills: allowing a late measurement to reopen an already-reaped or absent receipt.
test.each(["reaped", "absent"] as const)(
  "a late measurement leaves a terminal %s receipt unchanged",
  async (state) => {
    using f = retained();
    using db = new Database(f.path);
    const delayed = pauseMeasurement(f);
    const first = collectWorkspaces(delayed.options);
    await delayed.measured;
    if (state === "absent") f.trees.delete(id);
    expect(await collectWorkspaces(f.options)).toEqual(state === "reaped" ? one : zero);
    const terminal = receipt(db, id);
    expect(terminal).toMatchObject({ state });
    delayed.resume(changedUsage);
    expect(await first).toEqual(zero);
    expect(receipt(db, id)).toEqual(terminal);
    expect(f.removals).toEqual(state === "reaped" ? [id] : []);
    expect(f.reap()).toHaveLength(state === "reaped" ? 1 : 0);
  },
);

// Kills: treating measurement failure as absence, or discarding original usage when partial removal fails.
test("measurement and partial removal failures are reported and retried from their durable states", async () => {
  using f = retained();
  using db = new Database(f.path);
  const diagnostics: WorkspaceGcDiagnostic[] = [];
  const onDiagnostic = (diagnostic: WorkspaceGcDiagnostic): void => {
    diagnostics.push(diagnostic);
  };
  const pressure = {
    ...f.options,
    onDiagnostic,
    thresholds: { minDiskGiB: 10 },
    measure: (): Promise<{ freeDiskGiB: number; freeInodesPct: number }> =>
      Promise.resolve({ freeDiskGiB: 1, freeInodesPct: 100 }),
  };
  expect(
    await collectWorkspaces({
      ...f.options,
      onDiagnostic,
      resolveBackend: () => ({
        ...f.backend,
        measureWorkspaceTree: (): Promise<never> =>
          Promise.reject(new Error("measurement interrupted")),
      }),
    }),
  ).toEqual(zero);
  expect(receipt(db, id)).toEqual({ state: "claimed", bytes: null, inodes: null });
  expect(f.removals).toEqual([]);
  f.advance(60);
  expect(
    await collectUnderPressure({
      ...pressure,
      resolveBackend: () => ({
        ...f.backend,
        removeWorkspaceTree(leaseId: string): Promise<void> {
          f.trees.set(leaseId, changedUsage);
          return Promise.reject(new Error("partial unlink"));
        },
      }),
    }),
  ).toEqual(zero);
  expect(f.reap()).toEqual([]);
  expect(receipt(db, id)).toEqual({ state: "removing", ...usage });
  f.advance(60);
  const published: LeaseEvent[] = [];
  const options = {
    ...pressure,
    onEvent: (event: LeaseEvent): void => {
      published.push(event);
    },
  };
  expect(await collectUnderPressure(options)).toEqual(one);
  expect(await collectUnderPressure(options)).toEqual(zero);
  expect(receipt(db, id)).toEqual({ state: "reaped", ...usage });
  expect(f.reap()).toHaveLength(1);
  expect(published).toEqual(f.reap());
  expect(diagnostics).toEqual([
    { kind: "measurement-failed", leaseId: id },
    { kind: "removal-failed", leaseId: id },
  ]);
});

// Kills: hiding the legacy ownership fence from either caller-scoped or pressure collection.
test("both collectors diagnose an unproven legacy unit until it is marked cleaned", async () => {
  using f = fixture();
  f.acquire("legacy");
  using db = new Database(f.path);
  stripFixtureV5(db);
  db.run("PRAGMA user_version = 4");
  f.restart();
  f.acquire(id);
  f.release(id);
  f.advance(10);
  f.trees.set(id, usage);
  const diagnostics: WorkspaceGcDiagnostic[] = [];
  const options = {
    ...f.options,
    onDiagnostic: (diagnostic: WorkspaceGcDiagnostic): void => {
      diagnostics.push(diagnostic);
    },
  };
  expect(await collectWorkspaces(options)).toEqual(zero);
  expect(f.store.release("legacy", client).changed).toBe(true);
  expect(
    await collectUnderPressure({
      ...options,
      thresholds: { minDiskGiB: 10 },
      measure: () => Promise.resolve({ freeDiskGiB: 1, freeInodesPct: 100 }),
    }),
  ).toEqual(zero);
  expect(f.measurements).toEqual([]);
  expect(f.store.markCleaned("legacy").changed).toBe(true);
  expect(await collectWorkspaces(options)).toEqual(one);
  expect(diagnostics).toEqual([
    { kind: "legacy-units-unproven" },
    { kind: "legacy-units-unproven" },
  ]);
});
