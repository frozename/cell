import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdir, readFile, realpath, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { cleanup, harness, rejectionReason } from "./harness.js";

// Kills: using apparent size or following links in du, dropping filesystem confinement in rm, or skipping residue cleanup.
test("workspace GC uses canonical rooted helper arguments and confined GNU tool options", async () => {
  const state = await harness({ workspaceSync: true });
  try {
    const { backend, root, argvLog } = state;
    const parent = await realpath(join(root, "workspaces"));
    const workspace = join(parent, "owned");
    await mkdir(workspace);
    const key = createHash("sha256").update("owned").digest("hex");
    await mkdir(join(parent, ".stage", key), { recursive: true, mode: 0o700 });
    await writeFile(join(parent, ".stage", `${key}.publish`), "", { mode: 0o600 });
    expect(await backend.measureWorkspaceTree("owned")).toEqual({ bytes: 4096, inodes: 1 });
    await backend.removeWorkspaceTree("owned");
    expect(await backend.measureWorkspaceTree("owned")).toBeUndefined();
    const log = await readFile(argvLog, "utf8");
    expect(log).toContain(`\nmeasure-tree\n${parent}\n${key}\nowned\n`);
    expect(log).toContain(`\nremove-tree\n${parent}\n${key}\nowned\n`);
    const swept = log.indexOf(`\nsweep\n${parent}\n${key}\n`);
    const cleared = log.indexOf(`\nclear\n${parent}\n${key}\n`);
    expect(swept).toBeGreaterThan(-1);
    expect(cleared).toBeGreaterThan(swept);
    expect(log.indexOf("\nremove-tree\n")).toBeGreaterThan(cleared);
    expect(await readFile(join(root, "tree-tools.log"), "utf8")).toBe(
      "/usr/bin/du -P -sx -B1 -- owned\n" +
        "/usr/bin/du -P -sx --inodes --count-links -- owned\n" +
        "/bin/rm -rf --one-file-system --preserve-root=all -- owned\n",
    );
  } finally {
    await cleanup(state.root);
  }
});

// Kills: resolving a symlink at the lease's leaf, accepting reserved or escaping IDs, or failing on a missing tree.
test("workspace GC refuses symlink leaves, stage IDs and escaping IDs, but tolerates absence", async () => {
  const { root, backend, argvLog } = await harness({ workspaceSync: true });
  try {
    const outside = join(root, "outside");
    await mkdir(outside);
    await writeFile(join(outside, "keep"), "kept");
    await symlink(outside, join(root, "workspaces", "linked"));
    for (const id of [".stage", "../outside"]) {
      expect(await rejectionReason(backend.measureWorkspaceTree(id))).toContain("invalid lease id");
      expect(await rejectionReason(backend.removeWorkspaceTree(id))).toContain("invalid lease id");
    }
    expect(await Bun.file(argvLog).exists()).toBe(false);
    expect(await rejectionReason(backend.measureWorkspaceTree("linked"))).toContain("measurement");
    expect(await rejectionReason(backend.removeWorkspaceTree("linked"))).toContain("removal");
    expect(await readFile(join(outside, "keep"), "utf8")).toBe("kept");
    expect(await backend.measureWorkspaceTree("missing")).toBeUndefined();
    await backend.removeWorkspaceTree("missing");
    expect(await Bun.file(join(root, "tree-tools.log")).exists()).toBe(false);
  } finally {
    await cleanup(root);
  }
});
