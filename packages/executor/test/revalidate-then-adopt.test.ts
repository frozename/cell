import type { SuspectRevalidation, WorkspaceRevalidation } from "@cell/executor";

import { isMoveUnsettled, revalidateThenAdopt, WorkspaceMoveUnsettled } from "@cell/executor";
import { expect, test } from "bun:test";

const clean: WorkspaceRevalidation = { verdict: "clean", manifest: [] };

// Kills: adopting a tainted or unproven donor, or reporting its refusal without its verdict.
test.each<[string, SuspectRevalidation]>([
  ["tainted", { verdict: "tainted", reason: "hardlink", path: "linked" }],
  ["unproven", { verdict: "unproven", reason: "publish-pending" }],
])("a %s verdict is refused before any adoption", async (_name, verdict) => {
  const adoptions: string[] = [];
  const attempt = await revalidateThenAdopt(
    () => Promise.resolve(verdict),
    () => {
      adoptions.push("adopt");
      return Promise.resolve("/workspace/new");
    },
  );
  expect(attempt).toEqual({ kind: "refused", verdict });
  expect(adoptions).toEqual([]);
});

// Kills: dropping the verdict or the adopted path from a landed adoption.
test("a clean verdict adopts and reports the adopted path with its verdict", async () => {
  const attempt = await revalidateThenAdopt(
    () => Promise.resolve(clean),
    () => Promise.resolve("/workspace/new"),
  );
  expect(attempt).toEqual({ kind: "adopted", verdict: clean, workspaceRoot: "/workspace/new" });
});

// Kills: a failed adoption rejecting, or losing the error whose kind tells the caller whether
// the rename may still land.
test("a failed adoption reports the verdict and the adoption's own error", async () => {
  const error = new WorkspaceMoveUnsettled("helper exit could not be confirmed");
  const attempt = await revalidateThenAdopt(
    () => Promise.resolve(clean),
    () => Promise.reject(error),
  );
  expect(attempt).toEqual({ kind: "failed", verdict: clean, error });
  expect(attempt.kind === "failed" && isMoveUnsettled(attempt.error)).toBe(true);
});
