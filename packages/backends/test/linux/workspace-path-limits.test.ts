import { calculatePlan, type InspectedEntry } from "@cell/executor";
import { expect, test } from "bun:test";
import { mkdir, readdir, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { cleanup, harness, limits } from "./harness.js";

/** Nests `names` under `parent` from the innermost out, so that no call takes a long path. */
async function nest(parent: string, names: readonly string[]): Promise<void> {
  const [first = "d", ...rest] = names;
  let inner = join(parent, "inner");
  await mkdir(inner);
  await writeFile(join(inner, "file"), "x");
  for (const name of rest.toReversed()) {
    const outer = join(parent, "outer");
    await mkdir(outer);
    await rename(inner, join(outer, name));
    inner = join(parent, "inner");
    await rename(outer, inner);
  }
  await rename(inner, join(parent, first));
}

// Kills: refusing an inspected or removed path for its length in the row parser, the batch header
// or the helper, which would leave a tree a workload nested past the limit impossible to sync.
test("a tree nested past the path limit is inspected and removed", async () => {
  const state = await harness({ workspaceSync: true });
  try {
    const workspace = join(state.root, "workspaces", "deep");
    await mkdir(workspace);
    const unit = await state.backend.createLease({
      leaseId: "deep",
      workspaceRoot: workspace,
      kind: "check",
      limits,
    });
    try {
      const names = Array.from({ length: 24 }, () => "w".repeat(200));
      await nest(workspace, names);
      const { signal } = new AbortController();
      const rows: readonly InspectedEntry[] =
        (await unit.workspaceApplier?.inspect?.(signal)) ?? [];
      const paths = names.map((_, depth) => names.slice(0, depth + 1).join("/"));
      expect(rows.map(({ path }) => path)).toEqual([...paths, `${names.join("/")}/file`]);
      const { remove } = calculatePlan(
        [],
        [],
        "plan",
        rows.map(({ path }) => path),
      );
      expect(remove).toHaveLength(names.length + 1);
      await unit.workspaceApplier?.removeEntries(remove, signal);
      expect(await readdir(workspace)).toEqual([]);
    } finally {
      await unit.cleanup();
    }
  } finally {
    await cleanup(state.root);
  }
});
