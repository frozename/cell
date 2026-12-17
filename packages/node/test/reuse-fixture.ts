import type { AcquireRequest, ManifestEntry } from "@cell/contract";
import type { WorkspaceTreeUsage } from "@cell/executor";

import { Database } from "bun:sqlite";
import { expect } from "bun:test";

import type { WorkspaceAdoptEvent } from "../src/node-service/workspace-adopt.js";

import { createNodeService, type NodeService } from "../src/index.js";
import { LeaseStore } from "../src/lease-store.js";
import { collectWorkspaces } from "../src/workspace-gc.js";
import { acquireInput, data } from "./control-fixtures.js";
import { temporaryDatabase } from "./fixtures.js";
import { configure, type ServiceConfig } from "./node-service-fixture.js";

export const manifest: ManifestEntry[] = [
  { path: "src", type: "directory", size: 0, mtime: 0, mode: 0o755 },
];
export const stash: WorkspaceTreeUsage = { bytes: 4096, inodes: 2 };
export const policy = { retainS: 0, minRetainS: 0 };

export const shared = (overrides: Partial<AcquireRequest> = {}): AcquireRequest => ({
  ...acquireInput,
  requirements: { repoKey: "repo-1" },
  ...overrides,
});

export type Fixture = ServiceConfig & {
  service: NodeService;
  path: string;
  events: WorkspaceAdoptEvent[];
};

type Deps = Parameters<typeof createNodeService>[0];

export async function reuseService(
  reuse: "off" | "revalidate-only" | "on",
  extra: Partial<Deps> | ((deps: Deps) => Partial<Deps>) = {},
): Promise<Fixture & { [Symbol.asyncDispose](): Promise<void> }> {
  const db = temporaryDatabase();
  try {
    const config = configure(db.path);
    const events: WorkspaceAdoptEvent[] = [];
    const service = await createNodeService({
      ...config.deps,
      // A donor is adoptable only inside its retention window (endedAtS > now - retainS).
      workspaceRetention: { retainS: 600, minRetainS: 0 },
      workspaceReuse: reuse,
      onWorkspaceAdopt: (event) => {
        events.push(event);
      },
      ...(typeof extra === "function" ? extra(config.deps) : extra),
    });
    return {
      ...config,
      service,
      path: db.path,
      events,
      async [Symbol.asyncDispose](): Promise<void> {
        await service.close();
        db[Symbol.dispose]();
      },
    };
  } catch (error) {
    db[Symbol.dispose]();
    throw error;
  }
}

export async function release(f: Fixture, leaseId: string): Promise<void> {
  data(await f.service.control.release(f.base.auth({ leaseId })));
}

export function leaseRow(path: string, id: string): Record<string, unknown> {
  using db = new Database(path);
  const row = db.query("SELECT * FROM leases WHERE id = ?").get(id);
  expect(row).not.toBeNull();
  return row as Record<string, unknown>;
}

export function workspaceRow(path: string, id: string): Record<string, unknown> | null {
  using db = new Database(path);
  return db.query("SELECT * FROM workspaces WHERE leaseId = ?").get(id) as Record<
    string,
    unknown
  > | null;
}

export async function collect(
  f: Fixture,
  unreachable: ReadonlySet<string> = new Set(),
): Promise<{ removed: number; bytes: number; inodes: number }> {
  const probe = (id: string): void => {
    if (unreachable.has(id)) throw new Error("workspace tree unreachable");
  };
  const store = new LeaseStore(f.path, () => f.base.state.now);
  try {
    return await collectWorkspaces({
      store,
      client: "client",
      signal: new AbortController().signal,
      policy,
      resolveBackend: () => ({
        measureWorkspaceTree: async (id: string): Promise<WorkspaceTreeUsage | undefined> => {
          probe(id);
          return await Promise.resolve(f.controls.workspaces.has(id) ? stash : undefined);
        },
        removeWorkspaceTree: (id: string): Promise<void> => {
          f.controls.workspaces.delete(id);
          return Promise.resolve();
        },
        measureQuarantinedTree: async (id: string): Promise<WorkspaceTreeUsage | undefined> => {
          probe(id);
          return await Promise.resolve(f.controls.quarantined.has(id) ? stash : undefined);
        },
        removeQuarantinedTree: (id: string): Promise<void> => {
          f.controls.quarantined.delete(id);
          return Promise.resolve();
        },
      }),
    });
  } finally {
    store.close();
  }
}
