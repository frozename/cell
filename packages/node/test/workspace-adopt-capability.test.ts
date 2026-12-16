import type { IsolationBackend, WorkspaceRevalidation } from "@cell/executor";

import { expect, test } from "bun:test";

import { lease } from "./node-service-fixture.js";
import { leaseRow, manifest, release, reuseService, shared } from "./reuse-fixture.js";

type Capability = keyof Pick<
  IsolationBackend,
  | "revalidateWorkspace"
  | "adoptWorkspaceTree"
  | "quarantineWorkspaceTree"
  | "measureWorkspaceTree"
  | "measureQuarantinedTree"
  | "removeQuarantinedTree"
  | "sweepWorkspaceStage"
>;

const capabilities: readonly Capability[] = [
  "revalidateWorkspace",
  "adoptWorkspaceTree",
  "quarantineWorkspaceTree",
  "measureWorkspaceTree",
  "measureQuarantinedTree",
  "removeQuarantinedTree",
  "sweepWorkspaceStage",
];

// Kills: enabling reuse on a backend that can quarantine a tree but never
// measure or remove it under .quarantine, or never sweep a donor's stage key,
// so rejected trees and residue accumulate with nothing able to reclaim them.
test.each(capabilities)("a backend without %s never claims a donor", async (missing) => {
  await using f = await reuseService("on", (deps) => ({
    resolveBackend: (flavour, classId): IsolationBackend | undefined => {
      const backend = deps.resolveBackend(flavour, classId);
      return backend === undefined ? undefined : { ...backend, [missing]: undefined };
    },
  }));
  const donor = await lease(f.service, f, shared());
  await release(f, donor.leaseId);
  let revalidated = false;
  f.controls.revalidate = (): Promise<WorkspaceRevalidation> => {
    revalidated = true;
    return Promise.resolve({ verdict: "clean", manifest });
  };
  const grant = await lease(f.service, f, shared());
  expect(revalidated).toBe(false);
  expect(f.controls.adoptions).toEqual([]);
  expect(f.controls.quarantined.size).toBe(0);
  expect(f.controls.workspaces.has(donor.leaseId)).toBe(true);
  expect(f.controls.workspaces.has(grant.leaseId)).toBe(true);
  expect(leaseRow(f.path, donor.leaseId)).toMatchObject({ movedTo: null });
  expect(f.events.at(-1)).toEqual({
    kind: "workspace-adopt",
    leaseId: grant.leaseId,
    outcome: "skipped:backend-unsupported",
  });
});
