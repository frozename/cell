import type { WorkspaceRevalidation, WorkspaceTreeUsage } from "@cell/executor";

import { SyncLeaseInvalid } from "@cell/executor";
import { expect, test } from "bun:test";

import type { WorkspaceReuseStore } from "../src/workspace-reuse-store.js";

import {
  provisionWithReuse,
  type WorkspaceAdoptDeps,
} from "../src/node-service/workspace-adopt.js";

const LEASE = {
  leaseId: "adopter",
  client: "client",
  kind: "check",
  workspaceKey: "key",
  flavour: "linux-container",
  class: "default",
} as const;

type Calls = { released: [string, string, boolean][]; inspected: string[] };

function deps(calls: Calls, overrides: Partial<WorkspaceAdoptDeps> = {}): WorkspaceAdoptDeps {
  const inspect = (id: string): Promise<WorkspaceTreeUsage> => {
    calls.inspected.push(id);
    return Promise.resolve({ bytes: 1, inodes: 1 });
  };
  const reuseStore = {
    claimForReuse: () => ({
      donorId: "donor",
      donorState: "released",
      endedAtS: 1,
      needsRevalidation: false,
    }),
    releaseClaim: (donorId: string, leaseId: string, options: { tainted: boolean }): void => {
      calls.released.push([donorId, leaseId, options.tainted]);
    },
    donorManifest: () => [],
  } as unknown as WorkspaceReuseStore;
  return {
    createWorkspace: (id) => Promise.resolve(`/workspace/${id}`),
    setOwned: () => undefined,
    reuse: "on",
    reuseStore,
    backend: {
      measureWorkspaceTree: inspect,
      revalidateWorkspace: (request): Promise<WorkspaceRevalidation> => {
        calls.inspected.push(request.leaseId);
        return Promise.resolve({ verdict: "clean", manifest: [] });
      },
      adoptWorkspaceTree: () => Promise.reject(new Error("must not adopt")),
      quarantineWorkspaceTree: () => Promise.reject(new Error("must not quarantine")),
      measureQuarantinedTree: () => Promise.resolve(undefined),
      removeQuarantinedTree: () => Promise.resolve(),
      sweepWorkspaceStage: () => Promise.resolve(),
    },
    workspaces: {
      markWorkspaceUnready: (): number => {
        throw new SyncLeaseInvalid();
      },
      commitWorkspace: () => false,
    },
    ...overrides,
  };
}

// Kills: tainting a donor that was never inspected because the adopter's own
// readiness fence failed (not live, or workspace recovery incomplete).
test("an adopter-side fence failure releases the donor untainted and serves fresh", async () => {
  const calls: Calls = { released: [], inspected: [] };
  const provisioned = await provisionWithReuse(deps(calls), LEASE);
  expect(provisioned).toEqual({ workspaceRoot: "/workspace/adopter", origin: "fresh" });
  expect(calls.inspected).toEqual([]);
  expect(calls.released).toEqual([["donor", "adopter", false]]);
});

// Kills: tainting a donor for an adopter-side budget probe throw.
test("an adopter-side throw before inspection releases the donor untainted", async () => {
  const calls: Calls = { released: [], inspected: [] };
  const base = deps(calls);
  const provisioned = await provisionWithReuse(
    {
      ...base,
      workspaces: { markWorkspaceUnready: () => 1, commitWorkspace: () => false },
      workspaceStorageRemaining: () => {
        throw new Error("budget unavailable");
      },
    },
    LEASE,
  );
  expect(provisioned).toEqual({ workspaceRoot: "/workspace/adopter", origin: "fresh" });
  expect(calls.released).toEqual([["donor", "adopter", false]]);
});
