import { calculatePlan, type InspectedEntry, WorkPacer } from "@cell/executor";
import { expect, test } from "bun:test";
import { mkdir, readdir, realpath, rename, writeFile } from "node:fs/promises";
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

/** The directories a walk reports: all of them up to the first one past the path limit. */
function reported(names: readonly string[]): string[] {
  const paths: string[] = [];
  for (const name of names) {
    const parent = paths.at(-1);
    if (parent !== undefined && Buffer.byteLength(parent) > 4095) break;
    paths.push(parent === undefined ? name : `${parent}/${name}`);
  }
  return paths;
}

// Kills: refusing an inspected or removed path for its length in the row parser, the batch header
// or the helper; reporting what lies below a directory past the path limit, whose listing passes
// the inspection output cap in the deepest tree; and refusing to remove a tree nested deeper than
// the directories the helper holds open. Each would leave the tree impossible to sync.
test.each([
  { levels: 24, bytes: 200 },
  { levels: 600, bytes: 255 },
])("a tree of $levels names of $bytes bytes is inspected and removed", async (shape) => {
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
      const names = Array.from({ length: shape.levels }, () => "w".repeat(shape.bytes));
      await nest(workspace, names);
      const { signal } = new AbortController();
      const rows: readonly InspectedEntry[] =
        (await unit.workspaceApplier?.inspect?.(signal)) ?? [];
      const paths = reported(names);
      expect(rows.map(({ path }) => path)).toEqual(paths);
      const { remove } = await calculatePlan(
        [],
        [],
        "plan",
        new WorkPacer(() => undefined),
        rows.map(({ path }) => path),
      );
      expect(remove).toHaveLength(paths.length);
      await unit.workspaceApplier?.removeEntries(remove, signal);
      expect(await readdir(workspace)).toEqual([]);
    } finally {
      await unit.cleanup();
    }
  } finally {
    await cleanup(state.root);
  }
});

// Kills: refusing or leaving behind content nested deeper than twice the directories the helper
// holds open, or removing an entry beside the stale directory.
test("a stale directory is removed whatever the depth of its content", async () => {
  const state = await harness({ workspaceSync: true });
  try {
    const workspace = join(state.root, "workspaces", "deep");
    await mkdir(join(workspace, "stale"), { recursive: true });
    await writeFile(join(workspace, "kept"), "kept");
    const unit = await state.backend.createLease({
      leaseId: "deep",
      workspaceRoot: workspace,
      kind: "check",
      limits,
    });
    try {
      const names = Array.from({ length: 700 }, () => "d");
      await nest(join(workspace, "stale"), ["node_modules", ...names]);
      await writeFile(join(workspace, "stale", "beside"), "x");
      await unit.workspaceApplier?.removeEntries(["stale"], new AbortController().signal);
      expect(await readdir(workspace)).toEqual(["kept"]);
    } finally {
      await unit.cleanup();
    }
  } finally {
    await cleanup(state.root);
  }
});

// Kills: skipping what lies below a directory past the path limit in a revalidation, which would
// reuse a tree without having checked all of it.
test("a revalidation still reports what a tree holds past the path limit", async () => {
  const state = await harness({ workspaceSync: true });
  try {
    const workspace = join(await realpath(join(state.root, "workspaces")), "lease");
    await mkdir(workspace);
    const names = [...Array.from({ length: 24 }, () => "w".repeat(200)), "node_modules"];
    await nest(workspace, names);
    expect(
      await state.backend.revalidateWorkspace({ leaseId: "lease", manifest: [], managedViews: [] }),
    ).toEqual({ verdict: "tainted", reason: "protected-component", path: names.join("/") });
  } finally {
    await cleanup(state.root);
  }
});
