import { WorkspaceAdoptionPreChange } from "@cell/executor";
import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { chmod, mkdir, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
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

/** The full slot record: bindings and quarantine holds. */
async function record(root: string): Promise<{
  bindings: Record<string, string>;
  holds: Record<string, string>;
}> {
  const contents = await readFile(join(root, "workspaces", ".cell-slots", "bindings.json"), "utf8");
  const parsed: unknown = JSON.parse(contents);
  expect(typeof parsed === "object" && parsed !== null && "bindings" in parsed).toBe(true);
  const { bindings, holds } = parsed as { bindings?: unknown; holds?: unknown };
  return {
    bindings: bindings as Record<string, string>,
    holds: (holds ?? {}) as Record<string, string>,
  };
}

/**
 * A binding record written under a lease's feet, as a crashed call would leave it. A record
 * carrying the holds field stands in for a crash between the quarantine rename and the hold
 * write; a record without it stands in for a pre-upgrade store.
 */
async function writeRecord(
  root: string,
  bindings: Record<string, string>,
  holds?: Record<string, string>,
): Promise<void> {
  const directory = join(root, "workspaces", ".cell-slots");
  await mkdir(directory, { recursive: true });
  const record = holds === undefined ? { bindings } : { bindings, holds };
  await writeFile(join(directory, "bindings.json"), `${JSON.stringify(record)}\n`);
}

/** A legacy binding record — written before holds existed — under a lease's feet. */
async function writeBindings(root: string, record: Record<string, string>): Promise<void> {
  await writeRecord(root, record);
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
    // The parked tree still charges slot-0's project: the quarantine moved the binding into
    // a hold on the slot, and no lease may take the slot until the purge proves the tree gone.
    expect(await record(state.root)).toEqual({ bindings: {}, holds: { "slot-0": "keeper" } });
    expect(await rejectionReason(backend.createWorkspace("next", "slot-0"))).toContain("held");
    const usage = await backend.measureQuarantinedTree("keeper");
    expect(usage).toBeDefined();
    expect(await backend.measureWorkspaceTree("keeper")).toBeUndefined();
    await backend.removeQuarantinedTree("keeper");
    expect(await Bun.file(join(parent, ".quarantine", "keeper")).exists()).toBe(false);
    // The proven removal ends the hold: the slot is free for the next lease.
    expect(await record(state.root)).toEqual({ bindings: {}, holds: {} });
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

// Kills: a quarantine purge that removed the tree but died before releasing its hold —
// the hold must end on the purge retry, and a sweep must never end it or free a live lease's
// slot, because a sweep proves nothing about a quarantine hold.
test("a purge retried after the tree is already gone ends the hold", async () => {
  const state = await harness({ ...pool, workspaceSync: true });
  try {
    await provision(state.root);
    const backend = state.backend;
    await backend.createWorkspace("keeper", "slot-0");
    const parent = join(state.root, "workspaces");
    await writeFile(join(parent, "slot-0", "workspace", "keep"), "kept");
    await backend.quarantineWorkspaceTree("keeper");
    // A crash between the proven removal and the hold release left the tree gone and
    // the hold behind. A sweep never ends a hold: only the purge's own proven removal does.
    await rm(join(parent, ".quarantine", "keeper"), { recursive: true });
    await backend.sweepWorkspaceStage("keeper");
    expect(await record(state.root)).toEqual({ bindings: {}, holds: { "slot-0": "keeper" } });
    await backend.removeQuarantinedTree("keeper");
    expect(await record(state.root)).toEqual({ bindings: {}, holds: {} });
    // A sweep can never free a slot whose lease still has a tree.
    await backend.createWorkspace("live", "slot-1");
    await backend.sweepWorkspaceStage("live");
    expect(await bindings(state.root)).toEqual({ live: "slot-1" });
  } finally {
    await cleanup(state.root);
  }
});

// Kills: the reviewer's probe end to end — a fence-failed in-place adoption quarantines the
// adopted tree but must not leave the lease binding the slot the quarantined tree still
// charges. The fresh lease has to land in a different slot, the held slot must never be
// handed out, and the purge must free it.
test("a fence-rejected adopter's fresh workspace lands in a different slot than its hold", async () => {
  const state = await harness({ ...pool, workspaceSync: true });
  try {
    await provision(state.root);
    const backend = state.backend;
    const parent = join(state.root, "workspaces");
    const slotZero = join(parent, "slot-0", "workspace");
    await backend.createWorkspace("donor", "slot-0");
    await writeFile(join(slotZero, "keep"), "kept");
    expect(await backend.adoptWorkspaceTree("donor", "taker", "slot-1")).toBe(slotZero);
    // The fence rejects the lease: the adopted tree is quarantined and its slot held.
    await backend.quarantineWorkspaceTree("taker");
    expect(await record(state.root)).toEqual({ bindings: {}, holds: { "slot-0": "taker" } });
    // The held slot is refused even for the lease that holds it.
    expect(await rejectionReason(backend.createWorkspace("taker", "slot-0"))).toContain("held");
    // The fresh provision lands in a different slot, never the held one.
    expect(await backend.createWorkspace("taker")).toBe(join(parent, "slot-1", "workspace"));
    expect(await record(state.root)).toEqual({
      bindings: { taker: "slot-1" },
      holds: { "slot-0": "taker" },
    });
    // Automatic allocation skips the held slot too: the next lease takes slot-2.
    expect(await backend.createWorkspace("other")).toBe(join(parent, "slot-2", "workspace"));
    expect(await record(state.root)).toEqual({
      bindings: { taker: "slot-1", other: "slot-2" },
      holds: { "slot-0": "taker" },
    });
    // The purge proves the removal and releases only this lease's hold.
    await backend.removeQuarantinedTree("taker");
    expect(await record(state.root)).toEqual({
      bindings: { taker: "slot-1", other: "slot-2" },
      holds: {},
    });
    // The held slot is free for a fresh lease once the hold is released.
    expect(await backend.createWorkspace("next", "slot-0")).toBe(slotZero);
  } finally {
    await cleanup(state.root);
  }
});

// Kills: a sweep or removal reclaiming a binding whose lease has a tree parked under
// quarantine — the slot's project still charges the parked tree, so freeing the slot
// would hand the next lease usage it cannot see. The record stands in for a crash between
// the quarantine rename and the hold write: the binding is back, the tree is parked.
test("a binding with a quarantined tree is never reclaimed by a sweep or removal", async () => {
  const state = await harness({ ...pool, workspaceSync: true });
  try {
    await provision(state.root);
    const backend = state.backend;
    const parent = join(state.root, "workspaces");
    await backend.createWorkspace("keeper", "slot-0");
    await writeFile(join(parent, "slot-0", "workspace", "keep"), "kept");
    await backend.quarantineWorkspaceTree("keeper");
    // The quarantine rename committed; the hold write did not: the binding is back
    // while the tree stays parked under quarantine.
    await writeRecord(state.root, { keeper: "slot-0" }, {});
    await backend.sweepWorkspaceStage("keeper");
    expect(await bindings(state.root)).toEqual({ keeper: "slot-0" });
    await backend.removeWorkspaceTree("keeper");
    expect(await bindings(state.root)).toEqual({ keeper: "slot-0" });
    expect(await Bun.file(join(parent, ".quarantine", "keeper", "keep")).text()).toBe("kept");
    // Automatic allocation routes around the bound slot; it is not free to reclaim.
    expect(await backend.createWorkspace("next")).toBe(join(parent, "slot-1", "workspace"));
  } finally {
    await cleanup(state.root);
  }
});

// Kills: a legacy record migrating on read into a false hold — a binding whose lease has
// no quarantined tree must stay a binding, or its slot would strand with no owner.
test("a legacy record without a quarantined tree migrates no hold", async () => {
  const state = await harness({ ...pool, workspaceSync: true });
  try {
    await provision(state.root);
    const backend = state.backend;
    const parent = join(state.root, "workspaces");
    await writeBindings(state.root, { keeper: "slot-0" });
    expect(await backend.createWorkspace("next")).toBe(join(parent, "slot-1", "workspace"));
    expect(await record(state.root)).toEqual({
      bindings: { keeper: "slot-0", next: "slot-1" },
      holds: {},
    });
  } finally {
    await cleanup(state.root);
  }
});

// Kills: a legacy record read while a tree is parked under quarantine staying unmigrated —
// the held slot would stay allocatable to the very lease whose quarantined tree it charges.
test("a legacy record with a quarantined tree migrates into a hold on read", async () => {
  const state = await harness({ ...pool, workspaceSync: true });
  try {
    await provision(state.root);
    const backend = state.backend;
    const parent = join(state.root, "workspaces");
    // A parked tree with the pre-upgrade record still binding its lease.
    await mkdir(join(parent, ".quarantine", "keeper"), { recursive: true });
    await writeFile(join(parent, ".quarantine", "keeper", "keep"), "kept");
    await writeBindings(state.root, { keeper: "slot-0" });
    // The first read migrates the binding into a hold and allocates around it.
    expect(await backend.createWorkspace("next")).toBe(join(parent, "slot-1", "workspace"));
    expect(await record(state.root)).toEqual({
      bindings: { next: "slot-1" },
      holds: { "slot-0": "keeper" },
    });
    expect(await rejectionReason(backend.createWorkspace("other", "slot-0"))).toContain("held");
    // The purge that proves the removal ends the hold and frees the slot.
    await backend.removeQuarantinedTree("keeper");
    expect(await record(state.root)).toEqual({ bindings: { next: "slot-1" }, holds: {} });
    expect(await backend.createWorkspace("other", "slot-0")).toBe(
      join(parent, "slot-0", "workspace"),
    );
  } finally {
    await cleanup(state.root);
  }
});

// Kills: an adoption handing a donor's slot over while the donor still has a tree parked
// under quarantine — the adopter would inherit a slot whose project charges usage it
// cannot see or remove.
test("an adoption refuses a donor whose tree is parked under quarantine", async () => {
  const state = await harness({ ...pool, workspaceSync: true });
  try {
    await provision(state.root);
    const backend = state.backend;
    const parent = join(state.root, "workspaces");
    await backend.createWorkspace("keeper", "slot-0");
    await writeFile(join(parent, "slot-0", "workspace", "keep"), "kept");
    await backend.quarantineWorkspaceTree("keeper");
    // The quarantined lease re-binds to a free slot; the hold stays on slot-0.
    expect(await backend.createWorkspace("keeper")).toBe(join(parent, "slot-1", "workspace"));
    await writeFile(join(parent, "slot-1", "workspace", "mine"), "mine");
    const error = await caught(() => backend.adoptWorkspaceTree("keeper", "taker", "slot-1"));
    expect(error).toBeInstanceOf(WorkspaceAdoptionPreChange);
    expect((error as Error).message).toContain("quarantined tree");
    expect(await record(state.root)).toEqual({
      bindings: { keeper: "slot-1" },
      holds: { "slot-0": "keeper" },
    });
    expect(await Bun.file(join(parent, "slot-1", "workspace", "mine")).text()).toBe("mine");
  } finally {
    await cleanup(state.root);
  }
});

// Kills: a transfer releasing an adopter's previous slot while its workspace directory is
// still there — the tree would strand as residue no binding can ever locate again.
test("a transfer refuses while the adopter's previous slot still holds a workspace", async () => {
  const state = await harness({ ...pool, workspaceSync: true });
  try {
    await provision(state.root);
    const backend = state.backend;
    const parent = join(state.root, "workspaces");
    await backend.createWorkspace("donor", "slot-0");
    await writeFile(join(parent, "slot-0", "workspace", "keep"), "kept");
    await backend.createWorkspace("taker", "slot-1");
    await writeFile(join(parent, "slot-1", "workspace", "mine"), "mine");
    const error = await caught(() => backend.adoptWorkspaceTree("donor", "taker", "slot-1"));
    expect(error).toBeInstanceOf(WorkspaceAdoptionPreChange);
    expect((error as Error).message).toContain("previous slot");
    expect(await bindings(state.root)).toEqual({ donor: "slot-0", taker: "slot-1" });
    expect(await Bun.file(join(parent, "slot-1", "workspace", "mine")).text()).toBe("mine");
    // Once the adopter's tree is proven gone, the same transfer commits and releases.
    await backend.removeWorkspaceTree("taker");
    expect(await backend.adoptWorkspaceTree("donor", "taker", "slot-1")).toBe(
      join(parent, "slot-0", "workspace"),
    );
    expect(await bindings(state.root)).toEqual({ taker: "slot-0" });
    expect(await backend.createWorkspace("next", "slot-1")).toBe(
      join(parent, "slot-1", "workspace"),
    );
  } finally {
    await cleanup(state.root);
  }
});

// Kills: a purge releasing a hold it does not own — another lease's quarantined tree
// would then have no hold left on the slot it still charges.
test("a quarantine purge releases only the hold it owns", async () => {
  const state = await harness({ ...pool, workspaceSync: true });
  try {
    await provision(state.root);
    const backend = state.backend;
    const parent = join(state.root, "workspaces");
    await backend.createWorkspace("keeper", "slot-0");
    await writeFile(join(parent, "slot-0", "workspace", "keep"), "kept");
    await backend.quarantineWorkspaceTree("keeper");
    await backend.createWorkspace("other", "slot-1");
    await writeFile(join(parent, "slot-1", "workspace", "keep"), "kept");
    await backend.quarantineWorkspaceTree("other");
    expect(await record(state.root)).toEqual({
      bindings: {},
      holds: { "slot-0": "keeper", "slot-1": "other" },
    });
    await backend.removeQuarantinedTree("keeper");
    expect(await record(state.root)).toEqual({
      bindings: {},
      holds: { "slot-1": "other" },
    });
    expect(await rejectionReason(backend.createWorkspace("x", "slot-1"))).toContain("held");
    await backend.removeQuarantinedTree("other");
    expect(await record(state.root)).toEqual({ bindings: {}, holds: {} });
  } finally {
    await cleanup(state.root);
  }
});

// Kills: the write-failure window the quarantine rename leaves behind — the rename lands,
// the hold write fails, and the record still binds the lease to the slot its parked tree
// charges. The next allocation must convert that binding into the hold and land the fresh
// workspace in a different slot; while the record's directory stays unwritable the conversion
// write fails, and the allocation fails closed instead of serving the lease from the slot.
test("a fresh workspace after a failed hold write converts the binding into the hold first", async () => {
  const state = await harness({ ...pool, workspaceSync: true });
  const slotsDirectory = join(state.root, "workspaces", ".cell-slots");
  try {
    await provision(state.root);
    const backend = state.backend;
    const parent = join(state.root, "workspaces");
    await backend.createWorkspace("keeper", "slot-0");
    await writeFile(join(parent, "slot-0", "workspace", "keep"), "kept");
    // The record's directory goes unwritable: the quarantine rename lands, but the hold
    // write fails, leaving the binding on the slot the project still charges.
    await chmod(slotsDirectory, 0o500);
    expect(await caught(() => backend.quarantineWorkspaceTree("keeper"))).toBeInstanceOf(Error);
    // Fail closed while the directory stays unwritable: the conversion write fails, and the
    // node does not serve this lease from the slot the parked tree charges.
    expect(await caught(() => backend.createWorkspace("keeper"))).toBeInstanceOf(Error);
    await chmod(slotsDirectory, 0o700);
    // The record still shows the failed window: the binding stands, no hold, tree parked.
    expect(await record(state.root)).toEqual({ bindings: { keeper: "slot-0" }, holds: {} });
    expect(await Bun.file(join(parent, ".quarantine", "keeper", "keep")).text()).toBe("kept");
    // The fresh provisioning converts the stale binding into the hold and lands elsewhere.
    expect(await backend.createWorkspace("keeper")).toBe(join(parent, "slot-1", "workspace"));
    expect(await record(state.root)).toEqual({
      bindings: { keeper: "slot-1" },
      holds: { "slot-0": "keeper" },
    });
    // The hold fences slot-0 until the purge proves the removal, then frees it.
    expect(await rejectionReason(backend.createWorkspace("next", "slot-0"))).toContain("held");
    await backend.removeQuarantinedTree("keeper");
    expect(await record(state.root)).toEqual({ bindings: { keeper: "slot-1" }, holds: {} });
    expect(await backend.createWorkspace("next", "slot-0")).toBe(
      join(parent, "slot-0", "workspace"),
    );
  } finally {
    await chmod(slotsDirectory, 0o700).catch(() => undefined);
    await cleanup(state.root);
  }
});

// Kills: an alreadyHeld check that counts any lease's hold instead of this lease's own.
// Lease B has a recorded hold; lease A sits in the failed-hold-write window — its tree is
// parked, it has no hold, and its binding still names the slot that tree charges. B's hold
// must not pass for A's: A's fresh workspace converts its stale binding into A's own hold
// and lands in a slot that is neither bound nor held.
test("another lease's hold never stands in for this lease's missing hold", async () => {
  const state = await harness({ ...pool, workspaceSync: true });
  const slotsDirectory = join(state.root, "workspaces", ".cell-slots");
  try {
    await provision(state.root);
    const backend = state.backend;
    const parent = join(state.root, "workspaces");
    await backend.createWorkspace("lease-b", "slot-0");
    await backend.quarantineWorkspaceTree("lease-b");
    expect(await record(state.root)).toEqual({ bindings: {}, holds: { "slot-0": "lease-b" } });
    await backend.createWorkspace("lease-a", "slot-1");
    await writeFile(join(parent, "slot-1", "workspace", "keep"), "kept");
    await chmod(slotsDirectory, 0o500);
    expect(await caught(() => backend.quarantineWorkspaceTree("lease-a"))).toBeInstanceOf(Error);
    await chmod(slotsDirectory, 0o700);
    expect(await record(state.root)).toEqual({
      bindings: { "lease-a": "slot-1" },
      holds: { "slot-0": "lease-b" },
    });
    expect(await Bun.file(join(parent, ".quarantine", "lease-a", "keep")).text()).toBe("kept");
    expect(await backend.createWorkspace("lease-a")).toBe(join(parent, "slot-2", "workspace"));
    expect(await record(state.root)).toEqual({
      bindings: { "lease-a": "slot-2" },
      holds: { "slot-0": "lease-b", "slot-1": "lease-a" },
    });
    expect(await Bun.file(join(parent, ".quarantine", "lease-a", "keep")).text()).toBe("kept");
  } finally {
    await chmod(slotsDirectory, 0o700).catch(() => undefined);
    await cleanup(state.root);
  }
});

// Kills: a purge that releases the hold before the removal is proven — a failed removal
// would then free a slot the parked tree still charges, the r8 defect on the GC path.
test("a failed quarantine purge keeps the hold until the removal is proven", async () => {
  const state = await harness({ ...pool, workspaceSync: true });
  try {
    await provision(state.root);
    const backend = state.backend;
    const parent = join(state.root, "workspaces");
    await backend.createWorkspace("keeper", "slot-0");
    await writeFile(join(parent, "slot-0", "workspace", "keep"), "kept");
    await backend.quarantineWorkspaceTree("keeper");
    // The removal helper fails: the hold must survive the failed purge, and the
    // quarantined tree stays parked and charged.
    await writeFile(join(parent, "tree-rm-fail"), "");
    expect(await caught(() => backend.removeQuarantinedTree("keeper"))).toBeInstanceOf(Error);
    expect(await record(state.root)).toEqual({ bindings: {}, holds: { "slot-0": "keeper" } });
    expect(await Bun.file(join(parent, ".quarantine", "keeper", "keep")).text()).toBe("kept");
    await rm(join(parent, "tree-rm-fail"));
    // The retry proves the removal and ends the hold.
    await backend.removeQuarantinedTree("keeper");
    expect(await record(state.root)).toEqual({ bindings: {}, holds: {} });
  } finally {
    await cleanup(state.root);
  }
});

// Kills: the reclaim guards fencing a slot twice — once by the hold and again by the
// lease's fresh binding — so a stuck quarantine strands two slots per lease instead of
// one. Once the hold is recorded the hold, not the binding, fences the slot: the sweep and
// the removal reclaim the re-bound workspace with its tree, while the crash-window test
// pins the other direction (quarantined, no hold recorded: the binding stays).
test("a recorded hold fences its slot once and the re-bound workspace is reclaimed", async () => {
  const state = await harness({ ...pool, workspaceSync: true });
  try {
    await provision(state.root);
    const backend = state.backend;
    const parent = join(state.root, "workspaces");
    await backend.createWorkspace("taker", "slot-0");
    await writeFile(join(parent, "slot-0", "workspace", "keep"), "kept");
    await backend.quarantineWorkspaceTree("taker");
    // The normal path: the hold replaced the binding, and the fresh workspace re-bound
    // a different slot.
    expect(await backend.createWorkspace("taker")).toBe(join(parent, "slot-1", "workspace"));
    // The sweep reclaims the re-bound binding once the tree is proven absent: the
    // hold on slot-0 is already recorded, so the guard does not double-fence.
    await rm(join(parent, "slot-1", "workspace"), { recursive: true });
    await backend.sweepWorkspaceStage("taker");
    expect(await record(state.root)).toEqual({ bindings: {}, holds: { "slot-0": "taker" } });
    // The same holds for a removal of the re-bound workspace: the binding is forgotten
    // with its tree, and slot-1 is free for the next lease.
    expect(await backend.createWorkspace("taker")).toBe(join(parent, "slot-1", "workspace"));
    await writeFile(join(parent, "slot-1", "workspace", "mine"), "mine");
    await backend.removeWorkspaceTree("taker");
    expect(await record(state.root)).toEqual({ bindings: {}, holds: { "slot-0": "taker" } });
    expect(await backend.createWorkspace("next", "slot-1")).toBe(
      join(parent, "slot-1", "workspace"),
    );
    // The hold still fences slot-0 until the purge proves the removal.
    expect(await rejectionReason(backend.createWorkspace("other", "slot-0"))).toContain("held");
    await backend.removeQuarantinedTree("taker");
    expect(await record(state.root)).toEqual({ bindings: { next: "slot-1" }, holds: {} });
  } finally {
    await cleanup(state.root);
  }
});

// Kills: allocate converting a live re-bound binding into a second hold. A lease whose
// quarantine hold is already recorded keeps its fresh binding: the hold fences the
// quarantined slot on its own, and converting the live binding too would strand the tree
// it points at once the purge releases every hold. The repeated create must refuse on the
// exclusive mkdir and leave the record — and the live tree — untouched.
test("a repeated create over a re-bound workspace refuses instead of holding the live slot", async () => {
  const state = await harness({ ...pool, workspaceSync: true });
  try {
    await provision(state.root);
    const backend = state.backend;
    const parent = join(state.root, "workspaces");
    await backend.createWorkspace("taker", "slot-0");
    await writeFile(join(parent, "slot-0", "workspace", "keep"), "kept");
    // The quarantine succeeds and records the hold on slot-0.
    await backend.quarantineWorkspaceTree("taker");
    expect(await record(state.root)).toEqual({ bindings: {}, holds: { "slot-0": "taker" } });
    // The fresh workspace lands in slot-1 and carries a live tree.
    expect(await backend.createWorkspace("taker")).toBe(join(parent, "slot-1", "workspace"));
    await writeFile(join(parent, "slot-1", "workspace", "mine"), "mine");
    expect(await record(state.root)).toEqual({
      bindings: { taker: "slot-1" },
      holds: { "slot-0": "taker" },
    });
    // The repeated create finds the live binding with the tree parked elsewhere: it
    // refuses on the exclusive mkdir over the tree that is already there and changes
    // nothing — the live binding never becomes a second hold.
    expect(await rejectionReason(backend.createWorkspace("taker"))).toContain(
      "workspace directory could not be created",
    );
    expect(await record(state.root)).toEqual({
      bindings: { taker: "slot-1" },
      holds: { "slot-0": "taker" },
    });
    expect(await Bun.file(join(parent, "slot-1", "workspace", "mine")).text()).toBe("mine");
    // The hold still fences slot-0, and the purge releases only that hold: the live
    // binding and its tree survive the purge.
    expect(await rejectionReason(backend.createWorkspace("other", "slot-0"))).toContain("held");
    await backend.removeQuarantinedTree("taker");
    expect(await record(state.root)).toEqual({ bindings: { taker: "slot-1" }, holds: {} });
    expect(await Bun.file(join(parent, "slot-1", "workspace", "mine")).text()).toBe("mine");
  } finally {
    await cleanup(state.root);
  }
});

// Kills: the adoption quota gate pinning only the byte axis and letting an inode budget
// through that the slot project cannot enforce — the workload would then write past the
// inode class limit the slot quota reports.
test("the adoption quota gate pins the inode axis as tightly as the byte axis", async () => {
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
    // The byte axis matches; only the inode axis does not.
    const limits = {
      memGiB: 1,
      cpuPct: 100,
      pids: 64,
      timeoutS: 30,
      outputMaxBytes: 4096,
      diskGiB: 2,
      inodes: 2048,
    };
    const error = await caught(() =>
      backend.adoptWorkspaceTree("donor", "taker", "slot-1", limits),
    );
    expect(error).toBeInstanceOf(WorkspaceAdoptionPreChange);
    expect((error as Error).message).toContain("does not match the lease disk budget");
    expect(await bindings(state.root)).toEqual({ donor: "slot-0" });
    // With both axes matching, the transfer commits.
    const matching = { ...limits, inodes: 4096 };
    expect(await backend.adoptWorkspaceTree("donor", "taker", "slot-1", matching)).toBe(
      join(state.root, "workspaces", "slot-0", "workspace"),
    );
    expect(await bindings(state.root)).toEqual({ taker: "slot-0" });
  } finally {
    await cleanup(state.root);
  }
});
