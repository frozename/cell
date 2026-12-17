import { expect, test } from "bun:test";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

import type { MoveExit } from "#linux-workspace-move-process";

import { cleanup, harness, rejectionReason } from "./harness.js";

const slots = ["slot-0", "slot-1", "slot-2"];
const pool = { workspaceSlots: slots };

async function bindings(root: string): Promise<Record<string, string>> {
  // A pool that never bound a lease has no record file at all: absence is an empty pool state.
  let contents: string;
  try {
    contents = await readFile(join(root, "workspaces", ".cell-slots", "bindings.json"), "utf8");
  } catch (error) {
    if (error instanceof Error && (error as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw error;
  }
  const record: unknown = JSON.parse(contents);
  expect(typeof record === "object" && record !== null && "bindings" in record).toBe(true);
  return (record as { bindings: Record<string, string> }).bindings;
}

/** Provisioning creates the slot directories before any lease binds; the tests mirror that step. */
async function provision(root: string): Promise<void> {
  for (const slot of slots) await mkdir(join(root, "workspaces", slot), { recursive: true });
}

const settled = (code: number, stderr: string): MoveExit => ({
  kind: "exited",
  code,
  stderr: new TextEncoder().encode(stderr),
  outputLimitReached: false,
});

// Kills: an adoption that leaves the tree at the workspace root instead of the
// adopter's slot, keeps the donor's binding (and its slot) after the rename, or
// returns a path measurement and removal cannot resolve through the binding.
test("adoption binds the reused tree to the adopter's slot and releases the donor's", async () => {
  const state = await harness({ ...pool, workspaceSync: true });
  try {
    await provision(state.root);
    const backend = state.backend;
    const slotOne = join(state.root, "workspaces", "slot-1", "workspace");
    await backend.createWorkspace("donor", "slot-0");
    await writeFile(join(state.root, "workspaces", "slot-0", "workspace", "keep"), "kept");
    expect(await backend.adoptWorkspaceTree("donor", "taker", "slot-1")).toBe(slotOne);
    expect(await Bun.file(join(slotOne, "keep")).text()).toBe("kept");
    // The donor's slot is free for the next lease; only the adopter stays bound.
    expect(await bindings(state.root)).toEqual({ taker: "slot-1" });
    expect(await backend.createWorkspace("next", "slot-0")).toBe(
      join(state.root, "workspaces", "slot-0", "workspace"),
    );
    // Measurement and removal resolve the adopted tree through the adopter's binding.
    const usage = await backend.measureWorkspaceTree("taker");
    expect(usage).toBeDefined();
    expect(await backend.measureWorkspaceTree("donor")).toBeUndefined();
  } finally {
    await cleanup(state.root);
  }
});

// Kills: a failed or refused create on another lease removing, rebinding or
// stranding a workspace a previous lease already adopted into its slot.
test("another lease's failed create never touches an adopted workspace", async () => {
  const state = await harness({ ...pool, workspaceSync: true });
  try {
    await provision(state.root);
    const backend = state.backend;
    await backend.createWorkspace("donor", "slot-0");
    const slotOne = join(state.root, "workspaces", "slot-1", "workspace");
    await writeFile(join(state.root, "workspaces", "slot-0", "workspace", "keep"), "kept");
    await backend.adoptWorkspaceTree("donor", "taker", "slot-1");
    // The adopted slot cannot be handed to, or taken over by, another lease.
    expect(await rejectionReason(backend.createWorkspace("other", "slot-1"))).toContain(
      "already bound",
    );
    // The donor's tree moved with the adoption, so only the adopter stays bound.
    expect(await bindings(state.root)).toEqual({ taker: "slot-1" });
    // A fresh create on another free slot, then its removal, leaves the adopted tree alone.
    await backend.createWorkspace("other", "slot-2");
    await backend.removeWorkspaceTree("other");
    expect(await Bun.file(join(slotOne, "keep")).text()).toBe("kept");
    expect(await bindings(state.root)).toEqual({ taker: "slot-1" });
    // The adopter's own removal is the only one that takes the adopted tree away.
    await backend.removeWorkspaceTree("taker");
    expect(await Bun.file(slotOne).exists()).toBe(false);
    expect(await bindings(state.root)).toEqual({});
  } finally {
    await cleanup(state.root);
  }
});

// Kills: a failed adoption forgetting a binding it did not create, or keeping
// the binding this call created and holding a slot with no tree in it forever.
test("a refused adoption forgets only the binding this call created", async () => {
  const state = await harness({
    ...pool,
    internals: { runMove: (): Promise<MoveExit> => Promise.resolve(settled(1, "rename refused")) },
  });
  try {
    await provision(state.root);
    const backend = state.backend;
    await backend.createWorkspace("donor", "slot-0");
    await writeFile(join(state.root, "workspaces", "slot-0", "workspace", "keep"), "kept");
    expect(await rejectionReason(backend.adoptWorkspaceTree("donor", "taker", "slot-1"))).toContain(
      "adoption failed with exit code 1",
    );
    // The settled refusal proves the rename never landed: the adopter's fresh
    // binding is released, the donor keeps its binding and its tree.
    expect(await bindings(state.root)).toEqual({ donor: "slot-0" });
    expect(
      await Bun.file(join(state.root, "workspaces", "slot-0", "workspace", "keep")).text(),
    ).toBe("kept");
    // An unsettled helper may still rename into the slot, so its binding stays.
    const late = await harness({
      ...pool,
      internals: { runMove: (): Promise<MoveExit> => Promise.resolve({ kind: "unconfirmed" }) },
    });
    try {
      await provision(late.root);
      await late.backend.createWorkspace("donor", "slot-0");
      const unsettled = await rejectionReason(
        late.backend.adoptWorkspaceTree("donor", "taker", "slot-1"),
      );
      expect(unsettled).toMatch(/could not be confirmed/);
      expect(await bindings(late.root)).toEqual({ donor: "slot-0", taker: "slot-1" });
    } finally {
      await cleanup(late.root);
    }
  } finally {
    await cleanup(state.root);
  }
});

// Kills: an adoption guessing at a tree no binding proves, or binding the
// adopter before the donor's own binding is checked.
test("an adoption without a donor binding is refused and binds nothing", async () => {
  const state = await harness({ ...pool, workspaceSync: true });
  try {
    await provision(state.root);
    expect(
      await rejectionReason(state.backend.adoptWorkspaceTree("ghost", "taker", "slot-1")),
    ).toContain("no workspace slot binding");
    expect(await bindings(state.root)).toEqual({});
  } finally {
    await cleanup(state.root);
  }
});

// Kills: a slot tree quarantined under the slot's shared name — where the next
// binding of that slot would overwrite it — or its binding kept after the
// rename, which would hold the slot with no tree in it forever.
test("quarantining a slot tree parks it under the root's quarantine and frees the slot", async () => {
  const state = await harness({ ...pool, workspaceSync: true });
  try {
    await provision(state.root);
    const backend = state.backend;
    await backend.createWorkspace("keeper", "slot-0");
    const parent = join(state.root, "workspaces");
    await writeFile(join(parent, "slot-0", "workspace", "keep"), "kept");
    await backend.quarantineWorkspaceTree("keeper");
    expect(await Bun.file(join(parent, ".quarantine", "keeper", "keep")).text()).toBe("kept");
    expect(await Bun.file(join(parent, "slot-0", "workspace")).exists()).toBe(false);
    // The freed slot takes the next lease; the quarantined tree resolves by the lease id alone.
    expect(await bindings(state.root)).toEqual({});
    expect(await backend.createWorkspace("next", "slot-0")).toBe(
      join(parent, "slot-0", "workspace"),
    );
    const usage = await backend.measureQuarantinedTree("keeper");
    expect(usage).toBeDefined();
    expect(await backend.measureWorkspaceTree("keeper")).toBeUndefined();
    await backend.removeQuarantinedTree("keeper");
    expect(await Bun.file(join(parent, ".quarantine", "keeper")).exists()).toBe(false);
    // Removal after the tree is gone stays idempotent on the forgotten binding.
    await backend.removeQuarantinedTree("keeper");
  } finally {
    await cleanup(state.root);
  }
});
