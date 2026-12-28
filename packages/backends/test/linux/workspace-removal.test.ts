import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { TreeUsageCounter } from "#linux-workspace-tree";

import { cleanup, harness, rejectionReason } from "./harness.js";

const key = (id: string): string => createHash("sha256").update(id).digest("hex");

// Kills: using apparent size or following links in measurement, dropping filesystem confinement in rm, or skipping residue cleanup.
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
      "/usr/bin/find -P ./owned -xdev -printf %y %D:%i %n %b\\n\n" +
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

// Kills: trusting device IDs alone and descending into a same-device mount during GC.
test("workspace GC leaves mounted trees alone without excluding similarly named siblings", async () => {
  const { root, backend } = await harness({ workspaceSync: true });
  try {
    const parent = await realpath(join(root, "workspaces"));
    const mounted = join(parent, "mounted");
    const sibling = join(parent, "mounted-other");
    await mkdir(join(mounted, "nested mount"), { recursive: true });
    await mkdir(sibling);
    const sentinel = join(mounted, "nested mount", "keep");
    await writeFile(sentinel, "kept");
    const mount = (path: string): string =>
      `21 20 0:30 / ${path.replaceAll(" ", "\\040")} rw - ext4 source rw\n`;
    await writeFile(join(root, "tree-mountinfo"), mount(join(mounted, "nested mount")));
    expect(await rejectionReason(backend.measureWorkspaceTree("mounted"))).toContain("measurement");
    expect(await rejectionReason(backend.removeWorkspaceTree("mounted"))).toContain("removal");
    expect(await readFile(sentinel, "utf8")).toBe("kept");
    await writeFile(join(root, "tree-mountinfo"), mount(mounted));
    expect(await rejectionReason(backend.measureWorkspaceTree("mounted"))).toContain("measurement");
    expect(await backend.measureWorkspaceTree("mounted-other")).toEqual({ bytes: 4096, inodes: 1 });
    await backend.removeWorkspaceTree("mounted-other");
    expect(await backend.measureWorkspaceTree("mounted-other")).toBeUndefined();
  } finally {
    await cleanup(root);
  }
});

// Kills: ignoring rm's nonzero exit after an entry was already unlinked.
test("partial rm failure rejects instead of reporting a successful removal", async () => {
  const { root, backend } = await harness({ workspaceSync: true });
  try {
    const workspace = join(root, "workspaces", "owned");
    const first = join(workspace, "first");
    const last = join(workspace, "last");
    const fault = join(root, "tree-rm-fail");
    await mkdir(workspace);
    await writeFile(first, "");
    await writeFile(last, "");
    await writeFile(fault, "");
    expect(await rejectionReason(backend.removeWorkspaceTree("owned"))).toContain("removal");
    expect(await Bun.file(first).exists()).toBe(false);
    expect(await Bun.file(last).exists()).toBe(true);
    await rm(fault);
    await backend.removeWorkspaceTree("owned");
    expect(await backend.measureWorkspaceTree("owned")).toBeUndefined();
  } finally {
    await cleanup(root);
  }
});

// Kills: ignoring the configured Linux deadline for either tree measurement or removal.
test("GC applies the configured deadline to both tree operations", async () => {
  const { root, backend } = await harness({ workspaceSync: true, workspaceGcTimeoutMs: 150 });
  try {
    await mkdir(join(root, "workspaces", "owned"));
    await writeFile(join(root, "tree-delay"), "");
    expect(await rejectionReason(backend.measureWorkspaceTree("owned"))).toContain(
      "measurement timed out",
    );
    expect(await rejectionReason(backend.removeWorkspaceTree("owned"))).toContain(
      "removal did not finish; its helper was stopped",
    );
  } finally {
    await cleanup(root);
  }
});

// Kills: double-counting hardlinked blocks, undercounting linked directory entries, or ignoring find failures.
test("one walk counts allocated blocks per inode and counts every directory entry", async () => {
  const { root, backend } = await harness({ workspaceSync: true });
  try {
    await mkdir(join(root, "workspaces", "owned"));
    const stats = join(root, "tree-stats");
    await writeFile(stats, "d 8:1 2 8\nf 8:2 2 16\nf 8:2 2 16\nl 8:3 1 0\n");
    expect(await backend.measureWorkspaceTree("owned")).toEqual({ bytes: 12_288, inodes: 4 });
    await writeFile(join(root, "tree-find-fail"), "");
    expect(await rejectionReason(backend.measureWorkspaceTree("owned"))).toContain(
      "measurement failed",
    );
  } finally {
    await cleanup(root);
  }
});

// Kills: remembering every multiply linked inode without a limit, charging an inode past the limit in
// full on each of its names or not at all, or forgetting an inode remembered before the limit.
test("past the hardlink limit each name is charged its share of the inode's blocks", () => {
  const counted = (limit: number, lines: readonly string[]): unknown => {
    const counter = new TreeUsageCounter(limit);
    for (const line of lines) counter.add(line);
    return counter.usage();
  };
  const linked = ["f 8:10 2 16", "f 8:11 2 16", "f 8:12 3 16", "f 8:13 1 8"];
  const lines = ["d 8:2 4 8", ...linked, ...linked.slice(0, 3), "f 8:12 3 16"];
  // Every inode remembered: 8 + 16 + 16 + 16 + 8 blocks.
  expect(counted(3, lines)).toEqual({ bytes: 64n * 512n, inodes: 9n });
  // One remembered: the second inode is charged 8 blocks twice, the third 6 blocks three times.
  expect(counted(1, lines)).toEqual({ bytes: 66n * 512n, inodes: 9n });
});

// Kills: identifying an inode by a rounded number, or by its number alone across two devices.
test("inodes are told apart past the exact number range and across devices", () => {
  const counter = new TreeUsageCounter();
  for (const inode of ["8:9007199254740992", "8:9007199254740993", "8:7", "9:7", "8:7"])
    counter.add(`f ${inode} 2 1`);
  expect(counter.usage()).toEqual({ bytes: 4n * 512n, inodes: 5n });
});

// Kills: running the all-slot retention proof during an ordinary unbound removal retry,
// so one unavailable or unrelated slot turns an idempotent retry into a failure.
test("an unbound ordinary removal retry does not sweep proof slots", async () => {
  const state = await harness({ workspaceSlots: ["slot-0", "slot-1"], workspaceSync: true });
  try {
    await mkdir(join(state.root, "workspaces", "slot-0"));
    const outcome = await state.backend
      .removeWorkspaceTree("missing")
      .then(() => undefined)
      .catch((error: unknown) => error);
    expect(outcome).toBeUndefined();
    expect(existsSync(state.argvLog)).toBe(false);
  } finally {
    await cleanup(state.root);
  }
});

// Kills: treating a successful stage sweep as reclaim proof while its slot binding remains,
// or deleting the unowned tree that binding points at to make the proof succeed.
test("reclaim proof refuses a remaining slot binding without deleting its tree", async () => {
  const state = await harness({ workspaceSlots: ["slot-0"], workspaceSync: true });
  try {
    const { backend, root } = state;
    await mkdir(join(root, "workspaces", "slot-0"));
    const workspace = await backend.createWorkspace("crashed", "slot-0");
    const failure = await backend
      .proveWorkspaceReclaim("crashed")
      .then(() => undefined)
      .catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(Error);
    expect(existsSync(workspace)).toBe(true);
    const bindings = join(root, "workspaces", ".cell-slots", "bindings.json");
    expect(await readFile(bindings, "utf8")).toContain('"crashed":"slot-0"');
    await backend.removeWorkspaceTree("crashed");
    expect(existsSync(workspace)).toBe(false);
    await backend.proveWorkspaceReclaim("crashed");
    expect(await readFile(bindings, "utf8")).not.toContain('"crashed":"slot-0"');
  } finally {
    await cleanup(state.root);
  }
});

// Kills: coupling the all-slot artifact proof to an ordinary quarantine purge, or omitting
// the original slot's residue and publish marker from the separate retention proof.
test("quarantine purge stays ordinary while reclaim proof sweeps every slot", async () => {
  const state = await harness({ workspaceSlots: ["slot-0", "slot-1"], workspaceSync: true });
  try {
    const { backend, root } = state;
    const parent = join(root, "workspaces");
    for (const slot of ["slot-0", "slot-1"]) await mkdir(join(parent, slot), { recursive: true });
    await backend.createWorkspace("keeper", "slot-0");
    await writeFile(join(parent, "slot-0", "workspace", "keep"), "kept");
    const stage = join(parent, "slot-0", ".stage");
    await mkdir(join(stage, key("keeper")), { recursive: true, mode: 0o700 });
    await writeFile(join(stage, `${key("keeper")}.publish`), "", { mode: 0o600 });
    await backend.quarantineWorkspaceTree("keeper");
    expect(await backend.createWorkspace("keeper")).toBe(join(parent, "slot-1", "workspace"));
    await backend.removeWorkspaceTree("keeper");
    expect(existsSync(join(stage, key("keeper")))).toBe(true);
    await backend.removeQuarantinedTree("keeper");
    expect(existsSync(join(stage, key("keeper")))).toBe(true);
    expect(existsSync(join(parent, ".quarantine", "keeper"))).toBe(false);
    await backend.proveWorkspaceReclaim("keeper");
    expect(existsSync(join(stage, key("keeper")))).toBe(false);
    expect(existsSync(join(stage, `${key("keeper")}.publish`))).toBe(false);
  } finally {
    await cleanup(state.root);
  }
});
