import type { RevalidationRow, WorkspaceApplier } from "@cell/executor";

import { expect, test } from "bun:test";
import { link, mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { cleanup, harness, limits } from "./harness.js";

type CompleteInspect = NonNullable<WorkspaceApplier["inspectComplete"]>;

async function withCompleteInspector(
  run: (state: { workspace: string; argvLog: string; inspect: CompleteInspect }) => Promise<void>,
): Promise<void> {
  const state = await harness({ workspaceSync: true });
  try {
    const workspace = join(state.root, "workspaces", "complete");
    await mkdir(workspace);
    const unit = await state.backend.createLease({
      leaseId: "complete",
      workspaceRoot: workspace,
      kind: "check",
      limits,
    });
    try {
      const applier = unit.workspaceApplier;
      const inspect = applier?.inspectComplete?.bind(applier);
      expect(inspect).toBeDefined();
      if (inspect === undefined) throw new Error("Linux complete workspace inspector unavailable");
      await run({ workspace, argvLog: state.argvLog, inspect });
    } finally {
      await unit.cleanup();
    }
  } finally {
    await cleanup(state.root);
  }
}

function byPath(rows: readonly RevalidationRow[]): RevalidationRow[] {
  return [...rows].sort((left, right) => left.path.localeCompare(right.path));
}

function active(): AbortSignal {
  return new AbortController().signal;
}

// Kills: a complete inspection that, like the sync one, drops .git and node_modules, so the check
// cache keys a tree whose protected content it never saw.
test("reports protected components at every depth, and whether each is empty", async () => {
  await withCompleteInspector(async ({ inspect, workspace, argvLog }) => {
    await mkdir(join(workspace, "pkg", ".git"), { recursive: true });
    await writeFile(join(workspace, "pkg", ".git", "HEAD"), "ref: refs/heads/main\n");
    await mkdir(join(workspace, "node_modules"));
    await mkdir(join(workspace, "pkg", "node_modules"));
    await writeFile(join(workspace, "pkg", "node_modules", "index.js"), "changed");
    const rows = byPath(await inspect(active()));
    expect(rows.filter((row) => row.type === "protected")).toEqual([
      { path: "node_modules", type: "protected", node: "directory", empty: true },
      { path: "pkg/.git", type: "protected", node: "directory", empty: false },
      { path: "pkg/node_modules", type: "protected", node: "directory", empty: false },
    ]);
    expect(rows.map(({ path }) => path)).not.toContain("pkg/node_modules/index.js");
    expect(await readFile(argvLog, "utf8")).toContain("\nrevalidate\n");
  });
});

// Kills: hashing a hardlinked file as an ordinary one, whose content another path can change.
test("reports a hardlinked file as a hardlink row", async () => {
  await withCompleteInspector(async ({ inspect, workspace }) => {
    await writeFile(join(workspace, "a"), "1234");
    await link(join(workspace, "a"), join(workspace, "b"));
    expect(byPath(await inspect(active()))).toEqual([
      { path: "a", type: "hardlink" },
      { path: "b", type: "hardlink" },
    ]);
  });
});
