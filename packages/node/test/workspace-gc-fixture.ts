import type { IsolationBackend, WorkspaceTreeUsage } from "@cell/executor";
import type { Database } from "bun:sqlite";

import { expect } from "bun:test";

import type { LeaseEvent } from "../src/lease-schema.js";
import type { CollectWorkspacesOptions } from "../src/workspace-gc.js";

import { LeaseStore } from "../src/lease-store.js";
import { claims } from "./data-plane-fixtures.js";
import { grant, limits, temporaryDatabase } from "./fixtures.js";

export const zero = { removed: 0, bytes: 0, inodes: 0 };
export const usage = { bytes: 2048, inodes: 3 };
export const one = { removed: 1, ...usage };
export const policy = { retainS: 10, minRetainS: 3 };
export const client = claims.client;
export const admission = {
  flavour: "linux-container",
  effectivePriority: 0,
  preemptible: false,
} as const;
/** Every fixture lease is placed on this flavour and class. */
export const placement = { flavour: admission.flavour, classId: grant.class };

export type Backend = Required<
  Pick<IsolationBackend, "measureWorkspaceTree" | "removeWorkspaceTree">
> &
  Pick<
    IsolationBackend,
    | "measureQuarantinedTree"
    | "removeQuarantinedTree"
    | "sweepWorkspaceStage"
    | "proveWorkspaceReclaim"
    | "reclaimUnusedWorkspace"
  >;
export type GcFixture = Disposable & {
  readonly path: string;
  readonly store: LeaseStore;
  readonly options: CollectWorkspacesOptions;
  readonly trees: Map<string, WorkspaceTreeUsage>;
  readonly qtrees: Map<string, WorkspaceTreeUsage>;
  readonly measurements: string[];
  readonly removals: string[];
  readonly qmeasurements: string[];
  readonly qremovals: string[];
  readonly sweeps: string[];
  readonly backend: Backend;
  readonly now: number;
  advance(seconds: number): void;
  restart(): void;
  acquire(id: string, owner?: string, ttlS?: number): void;
  acquireUnprovisioned(id: string, owner?: string, ttlS?: number): void;
  release(id: string, owner?: string): void;
  reap(owner?: string): LeaseEvent[];
};

export function fixture(): GcFixture {
  const database = temporaryDatabase();
  let now = 100;
  let store = new LeaseStore(database.path, () => now);
  const trees = new Map<string, WorkspaceTreeUsage>();
  const qtrees = new Map<string, WorkspaceTreeUsage>();
  const measurements: string[] = [];
  const removals: string[] = [];
  const qmeasurements: string[] = [];
  const qremovals: string[] = [];
  const sweeps: string[] = [];
  const backend: Backend = {
    measureWorkspaceTree(id: string): Promise<WorkspaceTreeUsage | undefined> {
      measurements.push(id);
      return Promise.resolve(trees.get(id));
    },
    removeWorkspaceTree(id: string): Promise<void> {
      removals.push(id);
      trees.delete(id);
      return Promise.resolve();
    },
    measureQuarantinedTree(id: string): Promise<WorkspaceTreeUsage | undefined> {
      qmeasurements.push(id);
      return Promise.resolve(qtrees.get(id));
    },
    removeQuarantinedTree(id: string): Promise<void> {
      qremovals.push(id);
      qtrees.delete(id);
      return Promise.resolve();
    },
    sweepWorkspaceStage(id: string): Promise<void> {
      sweeps.push(id);
      return Promise.resolve();
    },
    proveWorkspaceReclaim(id: string): Promise<void> {
      sweeps.push(id);
      return Promise.resolve();
    },
  };
  const acquireUnprovisioned = (id: string, owner = client, ttlS = 20): void => {
    expect(
      store.acquire(
        { ...grant, ttlS, id, client: owner, slot: id, admission },
        {
          ...limits,
          slots: 500,
          cpuQuotaPct: 50_000,
          memGiB: 1_500,
        },
      ).granted,
    ).toBe(true);
  };
  return {
    path: database.path,
    get store(): LeaseStore {
      return store;
    },
    get options(): CollectWorkspacesOptions {
      return {
        store,
        resolveBackend: () => backend,
        policy,
        client,
        signal: new AbortController().signal,
      };
    },
    trees,
    qtrees,
    measurements,
    removals,
    qmeasurements,
    qremovals,
    sweeps,
    backend,
    advance(seconds: number): void {
      now += seconds;
    },
    get now(): number {
      return now;
    },
    restart(): void {
      store.close();
      store = new LeaseStore(database.path, () => now);
    },
    acquire(id: string, owner = client, ttlS = 20): void {
      acquireUnprovisioned(id, owner, ttlS);
      store.workspaceGc.setOwned(id, true);
    },
    acquireUnprovisioned,
    release(id: string, owner = client): void {
      expect(store.release(id, owner).changed).toBe(true);
      expect(store.markCleaned(id).changed).toBe(true);
    },
    reap(owner = client): LeaseEvent[] {
      return store.readEvents(owner, 0, 5000).filter(({ kind }) => kind === "reap");
    },
    [Symbol.dispose](): void {
      store.close();
      database[Symbol.dispose]();
    },
  };
}

export function receipt(db: Database, id: string): unknown {
  return db.query("SELECT state, bytes, inodes FROM workspace_gc WHERE leaseId = ?").get(id);
}
