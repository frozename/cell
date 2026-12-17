import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdir, readdir, readFile, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";

import type { LinuxContainerBackend } from "#linux-backend";

import { cleanup, harness, image, limits, rejectionReason } from "./harness.js";

const slots = ["slot-0", "slot-1", "slot-2"];
const pool = { workspaceSlots: slots };

async function bindings(root: string): Promise<Record<string, string>> {
  const record: unknown = JSON.parse(
    await readFile(join(root, "workspaces", ".cell-slots", "bindings.json"), "utf8"),
  );
  expect(typeof record === "object" && record !== null && "bindings" in record).toBe(true);
  return (record as { bindings: Record<string, string> }).bindings;
}

/** Provisioning creates the slot directories before any lease binds; the tests mirror that step. */
async function provision(root: string, names: readonly string[] = slots): Promise<void> {
  for (const slot of names) await mkdir(join(root, "workspaces", slot), { recursive: true });
}

// Kills: an empty, duplicate, hidden or reserved pool name slipping through to provisioning.
test("a slot pool must be non-empty, unique and safely named", async () => {
  for (const requested of [
    [] as readonly string[],
    ["slot-0", "slot-0"],
    ["slot-0", "../slot-1"],
    [".cell-slots"],
    ["workspace"],
  ]) {
    const rejected = await rejectionReason(
      (async (): Promise<LinuxContainerBackend> => {
        const rejected = await harness({ workspaceSlots: requested });
        await cleanup(rejected.root);
        return rejected.backend;
      })(),
    );
    expect(rejected).toMatch(/workspace slot/);
  }
});

// Kills: a slot pool whose slots share a project id or carry a non-positive or fractional one.
test("a slot pool project id must be a positive unique integer", async () => {
  for (const requested of [
    [
      { name: "slot-0", project: 101 },
      { name: "slot-1", project: 101 },
    ],
    [{ name: "slot-0", project: 0 }],
    [{ name: "slot-0", project: -1 }],
    [{ name: "slot-0", project: 1.5 }],
  ] as const) {
    const rejected = await rejectionReason(
      (async (): Promise<LinuxContainerBackend> => {
        const rejected = await harness({ workspaceSlots: requested });
        await cleanup(rejected.root);
        return rejected.backend;
      })(),
    );
    expect(rejected).toMatch(/workspace slot/);
  }
});

// Kills: binding a lease outside its slot, reusing one slot for two leases, or leaving the stage outside.
test("each lease is bound to one slot and keeps its stage inside it", async () => {
  const state = await harness({ ...pool, workspaceSync: true });
  try {
    await provision(state.root);
    const first = await state.backend.createWorkspace("lease-a", "slot-1");
    const second = await state.backend.createWorkspace("lease-b", "slot-0");
    expect(first).toBe(join(state.root, "workspaces", "slot-1", "workspace"));
    expect(second).toBe(join(state.root, "workspaces", "slot-0", "workspace"));
    // Re-creating the same lease's workspace fails on the exclusive mkdir over the
    // directory that is already there, per the create contract, and never moves it.
    expect(await rejectionReason(state.backend.createWorkspace("lease-a", "slot-1"))).toContain(
      "workspace directory could not be created",
    );
    expect(await bindings(state.root)).toEqual({ "lease-a": "slot-1", "lease-b": "slot-0" });
    for (const slot of ["slot-0", "slot-1"]) {
      expect((await stat(join(state.root, "workspaces", slot, ".stage"))).isDirectory()).toBe(true);
    }
    // A slot already bound to another lease cannot be taken over.
    expect(await rejectionReason(state.backend.createWorkspace("lease-c", "slot-1"))).toContain(
      "already bound",
    );
    // An unprovisioned slot name is refused, and a full pool refuses the next lease.
    expect(await rejectionReason(state.backend.createWorkspace("lease-c", "slot-9"))).toContain(
      "not in the configured pool",
    );
    // An unbound allocation takes the last free slot; a full pool refuses the next lease.
    expect(await state.backend.createWorkspace("lease-c", "slot-2")).toBe(
      join(state.root, "workspaces", "slot-2", "workspace"),
    );
    expect(await rejectionReason(state.backend.createWorkspace("lease-d"))).toContain("exhausted");
    expect(await bindings(state.root)).toEqual({
      "lease-a": "slot-1",
      "lease-b": "slot-0",
      "lease-c": "slot-2",
    });
  } finally {
    await cleanup(state.root);
  }
});

// Kills: allocation handing out the same slot twice under concurrency.
test("concurrent allocations never share a slot", async () => {
  const state = await harness({ ...pool, workspaceSync: true });
  try {
    await provision(state.root);
    const backend = state.backend;
    const ids = ["lease-0", "lease-1", "lease-2", "lease-3"];
    const allocated = await Promise.allSettled(ids.map((id) => backend.createWorkspace(id)));
    const bound = allocated.filter((result) => result.status === "fulfilled");
    const refused = allocated.filter((result) => result.status === "rejected");
    expect(bound.length).toBe(slots.length);
    expect(refused.length).toBe(ids.length - slots.length);
    const used = new Set(
      Object.values(await bindings(state.root)).map((slot) => `slot/${slot}/workspace`),
    );
    expect(used.size).toBe(slots.length);
  } finally {
    await cleanup(state.root);
  }
});

// Kills: a lease container mounted at another lease's slot workspace, or at the legacy leaf.
test("createLease accepts only the workspace bound to the lease", async () => {
  const state = await harness({ ...pool, workspaceSync: true });
  try {
    await provision(state.root);
    const backend = state.backend;
    const other = await backend.createWorkspace("lease-b", "slot-1");
    const workspace = await backend.createWorkspace("lease-a", "slot-0");
    const base = { leaseId: "lease-a", kind: "terminal" as const, limits };
    const created = await backend.createLease({ ...base, workspaceRoot: workspace });
    expect(created).toBeDefined();
    await created.cleanup();
    expect(
      await rejectionReason(
        backend.createLease({ ...base, leaseId: "lease-b", workspaceRoot: workspace }),
      ),
    ).toContain("slot binding");
    expect(
      await rejectionReason(
        backend.createLease({ ...base, leaseId: "lease-b", workspaceRoot: other }),
      ),
    ).toBeDefined();
    expect(
      await rejectionReason(
        backend.createLease({
          ...base,
          leaseId: "lease-c",
          workspaceRoot: join(state.root, "workspaces", "slot-0", "workspace"),
        }),
      ),
    ).toContain("slot binding");
  } finally {
    await cleanup(state.root);
  }
});

// Kills: measurement or removal walking the legacy leaf instead of the slot tree, or sweeping the shared stage.
test("workspace measurement and removal walk the bound slot tree", async () => {
  const state = await harness({ ...pool, workspaceSync: true });
  try {
    await provision(state.root);
    const { backend, root, argvLog } = state;
    await backend.createWorkspace("lease-a", "slot-1");
    const slot = await realpath(join(root, "workspaces", "slot-1"));
    const key = createHash("sha256").update("lease-a").digest("hex");
    await mkdir(join(slot, "workspace"), { recursive: true });
    expect(await backend.measureWorkspaceTree("lease-a")).toEqual({ bytes: 4096, inodes: 1 });
    await backend.removeWorkspaceTree("lease-a");
    const log = await readFile(argvLog, "utf8");
    expect(log).toContain(`\nmeasure-tree\n${slot}\n${key}\nworkspace\n`);
    expect(log).toContain(`\nremove-tree\n${slot}\n${key}\nworkspace\n`);
    // The stage swept is the slot's own, never a sibling slot's or the workspaces root's.
    expect(log).toContain(`\nsweep\n${slot}\n${key}\n`);
    expect(log).not.toContain(`\nsweep\n${await realpath(join(root, "workspaces"))}\n`);
    expect(log).not.toContain(`\nsweep\n${join(root, "workspaces", "slot-0")}\n`);
    // The binding is dropped once the tree is proven gone, so the slot can be reused.
    expect(await bindings(root)).toEqual({});
    // A removed tree reports absent rather than throwing, and a further removal succeeds:
    // a GC retry after the forget finishes instead of failing forever on the lost binding.
    expect(await backend.measureWorkspaceTree("lease-a")).toBeUndefined();
    await backend.removeWorkspaceTree("lease-a");
  } finally {
    await cleanup(state.root);
  }
});

// Kills: an unbound lease being measured, removed or checked for a pending publish against a
// path the binding never proved, or a removal retry failing because the binding is gone.
test("an unbound lease reports an absent tree and removes nothing", async () => {
  const state = await harness({ ...pool, workspaceSync: true });
  try {
    await provision(state.root);
    const backend = state.backend;
    expect(await backend.measureWorkspaceTree("lease-x")).toBeUndefined();
    await backend.removeWorkspaceTree("lease-x");
    expect(await backend.hasUnfinishedWorkspacePublish("lease-x")).toBe(false);
    await state.backend.createWorkspace("lease-x", "slot-0");
    expect(await backend.measureWorkspaceTree("lease-x")).toEqual({ bytes: 4096, inodes: 1 });
    expect(await backend.hasUnfinishedWorkspacePublish("lease-x")).toBe(false);
  } finally {
    await cleanup(state.root);
  }
});

// Kills: the unit workspace escaping the quota unit the lease's workspace lives in.
test("a unit workspace is created inside a slot", async () => {
  const state = await harness({ ...pool, workspaceSync: true });
  try {
    await provision(state.root);
    await state.backend.createUnit({
      leaseId: "unit-0",
      kind: "check",
      limits,
      image: image,
    });
    expect((await stat(join(state.root, "workspaces", "slot-0", "workspace"))).isDirectory()).toBe(
      true,
    );
    expect(await bindings(state.root)).toEqual({ "unit-0": "slot-0" });
  } finally {
    await cleanup(state.root);
  }
});

// Kills: the backend creating a slot directory itself, which could never carry a project quota.
test("binding refuses a slot directory provisioning never created", async () => {
  const state = await harness({ ...pool, workspaceSync: true });
  try {
    // No slot directory exists yet: an explicit slot is refused and the pool stays exhausted.
    expect(await rejectionReason(state.backend.createWorkspace("lease-a", "slot-1"))).toContain(
      "not provisioned",
    );
    expect(await rejectionReason(state.backend.createWorkspace("lease-b"))).toContain("exhausted");
    // A refused allocation persists no binding at all.
    expect(
      await rejectionReason(
        readFile(join(state.root, "workspaces", ".cell-slots", "bindings.json")),
      ),
    ).toContain("ENOENT");
    // Once provisioning creates the directory, the same slot binds normally.
    await mkdir(join(state.root, "workspaces", "slot-1"), { recursive: true });
    expect(await state.backend.createWorkspace("lease-a", "slot-1")).toBe(
      join(state.root, "workspaces", "slot-1", "workspace"),
    );
  } finally {
    await cleanup(state.root);
  }
});

// Kills: the node's free-slot fallback path — an admitted slot that refuses the lease, then one
// unslotted retry — dropping a live lease's binding when the exclusive workspace mkdir fails on
// the tree that is already there. The binding was not created by that call, so forgetting it
// would strand the tree: GC removal turns into a no-op and the slot is never freed.
test("a repeated unslotted createWorkspace keeps a live binding", async () => {
  const state = await harness({ ...pool, workspaceSync: true });
  try {
    await provision(state.root);
    const backend = state.backend;
    const workspace = await backend.createWorkspace("lease-a", "slot-1");
    // An admitted slot that holds this lease's own binding under another name refuses first —
    // the state the node's fallback retries from — and an unbound slot refuses as taken.
    expect(await rejectionReason(backend.createWorkspace("lease-a", "slot-0"))).toContain(
      "bound to another workspace slot",
    );
    // The unslotted retry finds the existing binding and fails on the exclusive mkdir over the
    // tree that is already there; the binding must survive the failed call untouched.
    expect(await rejectionReason(backend.createWorkspace("lease-a"))).toContain(
      "workspace directory could not be created",
    );
    expect(await bindings(state.root)).toEqual({ "lease-a": "slot-1" });
    // Measurement still resolves the live tree through the surviving binding.
    expect(await backend.measureWorkspaceTree("lease-a")).toEqual({ bytes: 4096, inodes: 1 });
    expect(workspace).toBe(join(state.root, "workspaces", "slot-1", "workspace"));
  } finally {
    await cleanup(state.root);
  }
});

// Kills: a failed workspace creation leaving its binding behind, which would hold the slot with
// no owned GC row to release it and the slot would never be reused.
test("a failed workspace creation releases the slot again", async () => {
  const state = await harness({ ...pool, workspaceSync: true });
  try {
    await provision(state.root);
    const backend = state.backend;
    // A dangling symlink at the workspace path reads as absent, so allocation proceeds and the
    // binding is written; the exclusive mkdir then fails because the symlink occupies the path.
    await symlink(
      join(state.root, "workspaces", "nowhere"),
      join(state.root, "workspaces", "slot-1", "workspace"),
    );
    expect(await rejectionReason(backend.createWorkspace("lease-a", "slot-1"))).toContain(
      "workspace directory could not be created",
    );
    // The failed allocation persists no binding, so the slot is not held.
    expect(await bindings(state.root)).toEqual({});
    // The same lease can bind once the residue is cleared.
    await rm(join(state.root, "workspaces", "slot-1", "workspace"));
    expect(await backend.createWorkspace("lease-a", "slot-1")).toBe(
      join(state.root, "workspaces", "slot-1", "workspace"),
    );
  } finally {
    await cleanup(state.root);
  }
});

// Kills: an explicitly requested slot with leftover workspace residue being bound on top of it,
// handing the next lease a workspace it did not create.
test("a slot with leftover workspace residue is not free", async () => {
  const state = await harness({ ...pool, workspaceSync: true });
  try {
    await provision(state.root);
    const backend = state.backend;
    // slot-1's workspace survived a lease that never finished: residue, not a free slot.
    await mkdir(join(state.root, "workspaces", "slot-1", "workspace"), { recursive: true });
    expect(await rejectionReason(backend.createWorkspace("lease-a", "slot-1"))).toContain(
      "workspace slot is not free",
    );
    // The refusal persists no binding at all.
    expect(
      await rejectionReason(
        readFile(join(state.root, "workspaces", ".cell-slots", "bindings.json")),
      ),
    ).toContain("ENOENT");
    // Automatic allocation skips the residue slot and takes a free one instead.
    expect(await backend.createWorkspace("lease-b")).toBe(
      join(state.root, "workspaces", "slot-0", "workspace"),
    );
    expect(await bindings(state.root)).toEqual({ "lease-b": "slot-0" });
  } finally {
    await cleanup(state.root);
  }
});

// Kills: a crashed lease's staging content counting against the quota of the slot it leaves
// behind, because reuse started from the dirty staging directory.
test("a fresh binding starts from an empty staging directory", async () => {
  const state = await harness({ ...pool, workspaceSync: true });
  try {
    await provision(state.root);
    const backend = state.backend;
    await backend.createWorkspace("lease-a", "slot-1");
    const stage = join(state.root, "workspaces", "slot-1", ".stage");
    await writeFile(join(stage, "residue"), "left behind by a crashed lease\n", { mode: 0o600 });
    // Removal sweeps the lease's own staging batch only; stray staging content survives, and
    // the binding is dropped once the tree is proven gone.
    await backend.removeWorkspaceTree("lease-a");
    expect(await bindings(state.root)).toEqual({});
    expect(await readdir(stage)).toContain("residue");
    // The next binding to the slot starts from an empty staging directory.
    await backend.createWorkspace("lease-b", "slot-1");
    expect(await readdir(stage)).toEqual([]);
    expect(await bindings(state.root)).toEqual({ "lease-b": "slot-1" });
  } finally {
    await cleanup(state.root);
  }
});
