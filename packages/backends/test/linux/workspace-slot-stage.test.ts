import { expect, test } from "bun:test";
import { chmod, mkdir, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { cleanup, harness, rejectionReason } from "./harness.js";

type State = Awaited<ReturnType<typeof harness>>;

const slots = ["slot-0", "slot-1", "slot-2"];

async function slotted(): Promise<State> {
  const state = await harness({ workspaceSlots: slots, workspaceSync: true });
  for (const slot of slots) await mkdir(join(state.root, "workspaces", slot), { recursive: true });
  return state;
}

function stageOf(state: State, slot: string): string {
  return join(state.root, "workspaces", slot, ".stage");
}

/**
 * Leaves a staged batch behind. Its directory refuses the service user the way one owned by a
 * subordinate uid does.
 */
async function leaveBatch(state: State, slot: string): Promise<void> {
  const batch = join(stageOf(state, slot), "a".repeat(64));
  await mkdir(join(batch, "0"), { recursive: true, mode: 0o700 });
  await writeFile(join(batch, "1"), "staged");
  await chmod(join(batch, "0"), 0o000);
}

async function release(state: State): Promise<void> {
  for (const slot of slots)
    await chmod(join(stageOf(state, slot), "a".repeat(64), "0"), 0o700).catch(() => undefined);
  await cleanup(state.root);
}

async function clears(state: State, slot: string): Promise<number> {
  const log = await readFile(state.argvLog, "utf8").catch(() => "");
  const parent = await realpath(join(state.root, "workspaces", slot));
  // The helper takes the parent, the lease's batch key, then the name to remove.
  return log
    .split(`\nremove-tree\n${parent}\n`)
    .slice(1)
    .filter((rest) => rest.split("\n")[1] === ".stage").length;
}

// Kills: clearing a slot's leftover stage as the service user, which cannot enter a staged directory it does not own.
test("a fresh binding clears a leftover stage through the workspace helper", async () => {
  const state = await slotted();
  try {
    await leaveBatch(state, "slot-1");
    await state.backend.createWorkspace("lease-a", "slot-1");
    expect(await readdir(stageOf(state, "slot-1"))).toEqual([]);
    expect(await clears(state, "slot-1")).toBe(1);
  } finally {
    await release(state);
  }
});

// Kills: launching a helper for every binding, although a released lease leaves its stage empty.
test("a fresh binding to a slot with an empty stage launches no helper", async () => {
  const state = await slotted();
  try {
    await mkdir(stageOf(state, "slot-0"), { mode: 0o755 });
    await state.backend.createWorkspace("lease-a", "slot-0");
    expect(await clears(state, "slot-0")).toBe(0);
    expect(await readdir(stageOf(state, "slot-0"))).toEqual([]);
  } finally {
    await release(state);
  }
});

// Kills: binding a slot whose stage was not cleared, letting that slot stop or delay every other binding, or never trying it again.
test("a slot whose stage cannot be cleared is refused and the others stay available", async () => {
  const state = await slotted();
  try {
    await leaveBatch(state, "slot-0");
    // The helper refuses to remove a tree that holds a mount.
    const mounts = join(state.root, "workspaces", "tree-mountinfo");
    const parent = await realpath(join(state.root, "workspaces", "slot-0"));
    await writeFile(mounts, `20 1 0:30 / ${parent}/.stage rw - ext4 source rw\n`);
    const { backend, root } = state;
    expect(await backend.createWorkspace("lease-a")).toBe(
      join(root, "workspaces", "slot-1", "workspace"),
    );
    expect(await clears(state, "slot-0")).toBe(1);
    expect(await backend.createWorkspace("lease-b")).toBe(
      join(root, "workspaces", "slot-2", "workspace"),
    );
    // The slot that failed is tried only once no other is free.
    expect(await clears(state, "slot-0")).toBe(1);
    expect(await rejectionReason(backend.createWorkspace("lease-c"))).toContain(
      "workspace slot stage could not be cleared",
    );
    expect(await rejectionReason(backend.createWorkspace("lease-c", "slot-0"))).toContain(
      "workspace slot stage could not be cleared",
    );
    expect(await readdir(stageOf(state, "slot-0"))).toHaveLength(1);
    await rm(mounts);
    expect(await backend.createWorkspace("lease-c")).toBe(
      join(root, "workspaces", "slot-0", "workspace"),
    );
    expect(await readdir(stageOf(state, "slot-0"))).toEqual([]);
  } finally {
    await release(state);
  }
});
