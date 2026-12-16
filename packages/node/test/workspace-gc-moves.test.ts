import type { WorkspaceTreeUsage } from "@cell/executor";

import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";

import { INFLIGHT_MOVE_GRACE_S } from "../src/workspace-gc-moves.js";
import { collectWorkspaces, type WorkspaceGcDiagnostic } from "../src/workspace-gc.js";
import { type Backend, fixture, type GcFixture, policy } from "./workspace-gc-fixture.js";

const STUCK = 33;

function reserved(f: GcFixture): string[] {
  using db = new Database(f.path);
  return db
    .query<{ leaseId: string }, []>("SELECT leaseId FROM workspace_move ORDER BY leaseId")
    .all()
    .map((row) => row.leaseId);
}

function seed(f: GcFixture): void {
  const reuse = f.store.workspaceReuse({ retainS: policy.retainS });
  for (let index = 0; index < STUCK; index += 1) {
    const id = `stuck-${String(index).padStart(2, "0")}`;
    f.acquire(id);
    f.release(id);
    reuse.beginMove([id]);
    f.advance(1);
  }
  // The newest marker: both of its paths measure, so it can be cleared.
  f.acquire("clearable");
  f.release("clearable");
  reuse.beginMove(["clearable"]);
  f.advance(INFLIGHT_MOVE_GRACE_S + 1);
}

// Kills: head-of-line blocking, where markers whose paths never measure fill
// every pass's window and starve a newer marker that could be cleared, and a
// persistent failure never surfacing beyond the per-pass measurement noise.
test("unmeasurable move markers neither starve a clearable one nor stay silent", async () => {
  using f = fixture();
  seed(f);
  const diagnostics: WorkspaceGcDiagnostic[] = [];
  let measured = 0;
  const options = {
    ...f.options,
    onDiagnostic: (diagnostic: WorkspaceGcDiagnostic): void => {
      diagnostics.push(diagnostic);
    },
    resolveBackend: (): Backend => ({
      ...f.backend,
      measureWorkspaceTree: (id: string): Promise<WorkspaceTreeUsage | undefined> => {
        measured += 1;
        return id.startsWith("stuck-")
          ? Promise.reject(new Error("backend unreachable"))
          : Promise.resolve(undefined);
      },
    }),
  };
  await collectWorkspaces(options);
  // Work per pass stays bounded by the window.
  expect(measured).toBeLessThanOrEqual(32);
  await collectWorkspaces(options);
  expect(reserved(f)).not.toContain("clearable");
  expect(reserved(f)).toHaveLength(STUCK);
  for (let pass = 0; pass < 6; pass += 1) await collectWorkspaces(options);
  const stuck = diagnostics.filter(({ kind }) => kind === "move-reservation-stuck");
  expect(stuck).toContainEqual({ kind: "move-reservation-stuck", leaseId: "stuck-00" });
  expect(stuck).toContainEqual({ kind: "move-reservation-stuck", leaseId: "stuck-32" });
});

// Kills: a missing backend being skipped silently and forever at the head of the window.
test("a marker whose backend is gone counts as a failed attempt", async () => {
  using f = fixture();
  const reuse = f.store.workspaceReuse({ retainS: policy.retainS });
  f.acquire("orphaned");
  f.release("orphaned");
  reuse.beginMove(["orphaned"]);
  f.advance(INFLIGHT_MOVE_GRACE_S + 1);
  const diagnostics: WorkspaceGcDiagnostic[] = [];
  const options = {
    ...f.options,
    onDiagnostic: (diagnostic: WorkspaceGcDiagnostic): void => {
      diagnostics.push(diagnostic);
    },
    resolveBackend: (): undefined => undefined,
  };
  for (let pass = 0; pass < 5; pass += 1) await collectWorkspaces(options);
  expect(diagnostics).toContainEqual({ kind: "move-reservation-stuck", leaseId: "orphaned" });
  expect(reserved(f)).toEqual(["orphaned"]);
  // A fresh reservation of the name starts its count over.
  reuse.beginMove(["orphaned"]);
  using db = new Database(f.path);
  expect(db.query("SELECT failures FROM workspace_move").get()).toEqual({ failures: 0 });
});
