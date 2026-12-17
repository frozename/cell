import { WorkspaceAdoptionPreChange } from "@cell/executor";
import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdir, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { cleanup, fakeStorageProber, harness, rejectionReason } from "./harness.js";

const slots = ["slot-0", "slot-1", "slot-2"];
const pool = { workspaceSlots: slots };
const key = (id: string): string => createHash("sha256").update(id).digest("hex");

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

/** A binding record written under a lease's feet, as a crashed call would leave it. */
async function writeBindings(root: string, record: Record<string, string>): Promise<void> {
  const directory = join(root, "workspaces", ".cell-slots");
  await mkdir(directory, { recursive: true });
  await writeFile(join(directory, "bindings.json"), `${JSON.stringify({ bindings: record })}\n`);
}

/** Provisioning creates the slot directories before any lease binds; the tests mirror that step. */
async function provision(root: string): Promise<void> {
  for (const slot of slots) await mkdir(join(root, "workspaces", slot), { recursive: true });
}

/** Captures a rejection's error object; a resolved call fails the test. */
async function caught(run: () => Promise<unknown>): Promise<unknown> {
  try {
    await run();
  } catch (error) {
    return error;
  }
  throw new Error("expected the call to be refused");
}

// Kills: an adoption that renames across slots — which on a quota filesystem crosses the
// project boundary and fails — keeps the donor's binding after the transfer, or binds the
// adopter to a slot the tree was never placed in.
test("adoption transfers the donor's slot binding in place and leaves every tree put", async () => {
  const state = await harness({ ...pool, workspaceSync: true });
  try {
    await provision(state.root);
    const backend = state.backend;
    const slotZero = join(state.root, "workspaces", "slot-0", "workspace");
    await backend.createWorkspace("donor", "slot-0");
    await writeFile(join(slotZero, "keep"), "kept");
    // The requested slot only names the admitted pool entry: the tree cannot move, so
    // placement follows the donor's slot and the admitted slot is never bound.
    expect(await backend.adoptWorkspaceTree("donor", "taker", "slot-1")).toBe(slotZero);
    expect(await Bun.file(join(slotZero, "keep")).text()).toBe("kept");
    expect(await Bun.file(join(state.root, "workspaces", "slot-1", "workspace")).exists()).toBe(
      false,
    );
    // One atomic write moved the binding: the donor is unbound, the adopter bound.
    expect(await bindings(state.root)).toEqual({ taker: "slot-0" });
    // Measurement and removal resolve the adopted tree through the adopter's binding.
    expect(await backend.measureWorkspaceTree("taker")).toBeDefined();
    expect(await backend.measureWorkspaceTree("donor")).toBeUndefined();
    // The donor's stage residue was swept under the donor's key, and no rename ran.
    const log = await readFile(state.argvLog, "utf8");
    expect(log).toContain(
      `\nsweep\n${await realpath(join(state.root, "workspaces", "slot-0"))}\n${key("donor")}\n`,
    );
    expect(log).not.toContain("adopt-tree");
    // The admitted slot stayed free for the next lease.
    expect(await backend.createWorkspace("next", "slot-1")).toBe(
      join(state.root, "workspaces", "slot-1", "workspace"),
    );
  } finally {
    await cleanup(state.root);
  }
});

// Kills: a failed or refused create on another lease removing, rebinding or stranding
// a workspace a previous lease already adopted in place.
test("another lease's failed create never touches an in-place adopted workspace", async () => {
  const state = await harness({ ...pool, workspaceSync: true });
  try {
    await provision(state.root);
    const backend = state.backend;
    await backend.createWorkspace("donor", "slot-0");
    const slotZero = join(state.root, "workspaces", "slot-0", "workspace");
    await writeFile(join(slotZero, "keep"), "kept");
    await backend.adoptWorkspaceTree("donor", "taker", "slot-1");
    // The adopted slot cannot be handed to, or taken over by, another lease.
    expect(await rejectionReason(backend.createWorkspace("other", "slot-0"))).toContain(
      "already bound",
    );
    expect(await bindings(state.root)).toEqual({ taker: "slot-0" });
    // A fresh create on the untouched slot, then its removal, leaves the tree alone.
    await backend.createWorkspace("other", "slot-1");
    await backend.removeWorkspaceTree("other");
    expect(await Bun.file(join(slotZero, "keep")).text()).toBe("kept");
    expect(await bindings(state.root)).toEqual({ taker: "slot-0" });
    // The adopter's own removal is the only one that takes the adopted tree away.
    await backend.removeWorkspaceTree("taker");
    expect(await stat(slotZero).catch(() => undefined)).toBeUndefined();
    expect(await bindings(state.root)).toEqual({});
  } finally {
    await cleanup(state.root);
  }
});

// Kills: a slot-path adoption that already wrote a binding, renamed a tree, or touched
// the donor's slot before refusing: every refusal must be a pre-change refusal the
// caller can treat as settled.
test("a refused in-place adoption changes nothing and reports a pre-change refusal", async () => {
  const state = await harness({ ...pool, workspaceSync: true });
  try {
    await provision(state.root);
    const backend = state.backend;
    await backend.createWorkspace("donor", "slot-0");
    const slotZero = join(state.root, "workspaces", "slot-0", "workspace");
    await writeFile(join(slotZero, "keep"), "kept");
    // The donor's tree is gone: the transfer refuses, and the bindings record, the
    // slot and the donor's state are exactly as they were.
    await rm(slotZero, { recursive: true });
    const error = await caught(() => backend.adoptWorkspaceTree("donor", "taker", "slot-1"));
    expect(error).toBeInstanceOf(WorkspaceAdoptionPreChange);
    expect((error as Error).message).toContain("donor workspace directory is missing");
    expect(await bindings(state.root)).toEqual({ donor: "slot-0" });
    expect(await Bun.file(join(state.root, "workspaces", "slot-1", "workspace")).exists()).toBe(
      false,
    );
    // A donor with no binding at all refuses the same way, having bound nothing.
    const ghost = await caught(() => backend.adoptWorkspaceTree("ghost", "taker", "slot-1"));
    expect(ghost).toBeInstanceOf(WorkspaceAdoptionPreChange);
    expect((ghost as Error).message).toContain("no workspace slot binding");
    expect(await bindings(state.root)).toEqual({ donor: "slot-0" });
  } finally {
    await cleanup(state.root);
  }
});

// Kills: an in-place adoption that hands the adopter a slot whose quota does not enforce
// the adopter's budget — the workload would then write past or short of what the class
// allows — or one that checks only on a mismatch and lets every budget through.
test("an adoption whose slot quota does not match the budget refuses before any change", async () => {
  const state = await harness({
    workspaceSlots: slots.map((name, index) => ({ name, project: 100 + index })),
    workspaceSync: true,
    internals: {
      storageProber: fakeStorageProber({}, [], { hardBytes: 2 * 1024 ** 3, hardInodes: 4096 }),
    },
  });
  try {
    await provision(state.root);
    const backend = state.backend;
    await backend.createWorkspace("donor", "slot-0");
    await writeFile(join(state.root, "workspaces", "slot-0", "workspace", "keep"), "kept");
    const limits = {
      memGiB: 1,
      cpuPct: 100,
      pids: 64,
      timeoutS: 30,
      outputMaxBytes: 4096,
      diskGiB: 1,
      inodes: 4096,
    };
    const error = await caught(() =>
      backend.adoptWorkspaceTree("donor", "taker", "slot-1", limits),
    );
    expect(error).toBeInstanceOf(WorkspaceAdoptionPreChange);
    expect((error as Error).message).toContain("does not match the lease disk budget");
    expect(await bindings(state.root)).toEqual({ donor: "slot-0" });
    expect(await Bun.file(join(state.root, "workspaces", "slot-1", "workspace")).exists()).toBe(
      false,
    );
    // The matching budget transfers: the gate refuses mismatches, not adoptions.
    const matching = { ...limits, diskGiB: 2 };
    expect(await backend.adoptWorkspaceTree("donor", "taker", "slot-1", matching)).toBe(
      join(state.root, "workspaces", "slot-0", "workspace"),
    );
    expect(await bindings(state.root)).toEqual({ taker: "slot-0" });
  } finally {
    await cleanup(state.root);
  }
});

// Kills: the transfer keeping the adopter's own previous binding — the slot it was
// admitted to would then leak, held by a lease that moved elsewhere.
test("the transfer releases the adopter's own previous slot in the same write", async () => {
  const state = await harness({ ...pool, workspaceSync: true });
  try {
    await provision(state.root);
    const backend = state.backend;
    await backend.createWorkspace("donor", "slot-0");
    await writeFile(join(state.root, "workspaces", "slot-0", "workspace", "keep"), "kept");
    // The adopter was admitted to slot-1 but died before its workspace mkdir; its
    // binding is residue a later adoption must release, not stack on.
    await writeBindings(state.root, { donor: "slot-0", taker: "slot-1" });
    expect(await backend.adoptWorkspaceTree("donor", "taker", "slot-1")).toBe(
      join(state.root, "workspaces", "slot-0", "workspace"),
    );
    expect(await bindings(state.root)).toEqual({ taker: "slot-0" });
    // The released slot is free for the next lease: no binding, no residue.
    expect(await backend.createWorkspace("next", "slot-1")).toBe(
      join(state.root, "workspaces", "slot-1", "workspace"),
    );
  } finally {
    await cleanup(state.root);
  }
});

// Kills: createWorkspace returning a bound path whose directory was never created —
// the node would then provision into a workspace the backend never made.
test("a binding whose directory is missing is completed exclusively, never handed back absent", async () => {
  const state = await harness({ ...pool, workspaceSync: true });
  try {
    await provision(state.root);
    const backend = state.backend;
    // A binding recorded by a call that died before its workspace mkdir: the slot is
    // bound, the tree was never created.
    await writeBindings(state.root, { stale: "slot-0" });
    const slotZero = join(state.root, "workspaces", "slot-0", "workspace");
    expect(await backend.createWorkspace("stale", "slot-0")).toBe(slotZero);
    expect((await stat(slotZero)).isDirectory()).toBe(true);
    // An existing directory is still refused by the exclusive create contract, and
    // the pre-existing binding is never forgotten.
    expect(await rejectionReason(backend.createWorkspace("stale", "slot-0"))).toBeTruthy();
    expect(await bindings(state.root)).toEqual({ stale: "slot-0" });
  } finally {
    await cleanup(state.root);
  }
});

// Kills: a quarantine that frees its slot while the parked tree still charges the
// slot's project, letting the next lease land on usage it cannot see.
test("quarantining a slot tree parks it under the root's quarantine and holds its slot", async () => {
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
    // The parked tree still charges slot-0's project: its binding is the hold, and no
    // lease may take the slot until the quarantine purge proves the tree gone.
    expect(await bindings(state.root)).toEqual({ keeper: "slot-0" });
    expect(await rejectionReason(backend.createWorkspace("next", "slot-0"))).toContain(
      "already bound",
    );
    const usage = await backend.measureQuarantinedTree("keeper");
    expect(usage).toBeDefined();
    expect(await backend.measureWorkspaceTree("keeper")).toBeUndefined();
    await backend.removeQuarantinedTree("keeper");
    expect(await Bun.file(join(parent, ".quarantine", "keeper")).exists()).toBe(false);
    // The proven removal ends the hold: the binding is gone and the slot is reusable.
    expect(await bindings(state.root)).toEqual({});
    expect(await backend.createWorkspace("next", "slot-0")).toBe(
      join(parent, "slot-0", "workspace"),
    );
    // Removal after the tree is gone stays idempotent on the forgotten binding.
    await backend.removeQuarantinedTree("keeper");
  } finally {
    await cleanup(state.root);
  }
});

// Kills: a binding whose lease never comes back holding its slot forever. The sweep
// reclaims it only once the lease's tree is proven absent and nothing is parked.
test("a sweep reclaims a terminal lease's binding only with its tree proven gone", async () => {
  const state = await harness({ ...pool, workspaceSync: true });
  try {
    await provision(state.root);
    const backend = state.backend;
    await backend.createWorkspace("live", "slot-0");
    await writeFile(join(state.root, "workspaces", "slot-0", "workspace", "keep"), "kept");
    // A lease whose binding outlived its tree: the tree is removed, the binding left.
    await backend.createWorkspace("gone", "slot-1");
    await rm(join(state.root, "workspaces", "slot-1", "workspace"), { recursive: true });
    // The lease with a tree keeps its binding: the slot is not free to reclaim.
    await backend.sweepWorkspaceStage("live");
    expect(await bindings(state.root)).toEqual({ live: "slot-0", gone: "slot-1" });
    // The lease whose tree is proven absent frees its slot for the next lease.
    await backend.sweepWorkspaceStage("gone");
    expect(await bindings(state.root)).toEqual({ live: "slot-0" });
    expect(await backend.createWorkspace("next", "slot-1")).toBe(
      join(state.root, "workspaces", "slot-1", "workspace"),
    );
  } finally {
    await cleanup(state.root);
  }
});

// Kills: a quarantine purge that removed the tree but died before its forget — the
// hold must end on the retry, while a sweep still never frees a live lease's slot.
test("a purge retried after the tree is already gone ends the hold", async () => {
  const state = await harness({ ...pool, workspaceSync: true });
  try {
    await provision(state.root);
    const backend = state.backend;
    await backend.createWorkspace("keeper", "slot-0");
    const parent = join(state.root, "workspaces");
    await writeFile(join(parent, "slot-0", "workspace", "keep"), "kept");
    await backend.quarantineWorkspaceTree("keeper");
    // A crash between the proven removal and the forget left the tree gone and the
    // hold behind: the reclaim ends it through the sweep.
    await rm(join(parent, ".quarantine", "keeper"), { recursive: true });
    await backend.sweepWorkspaceStage("keeper");
    expect(await bindings(state.root)).toEqual({});
    // A sweep can never free a slot whose lease still has a tree.
    await backend.createWorkspace("live", "slot-1");
    await backend.sweepWorkspaceStage("live");
    expect(await bindings(state.root)).toEqual({ live: "slot-1" });
  } finally {
    await cleanup(state.root);
  }
});
