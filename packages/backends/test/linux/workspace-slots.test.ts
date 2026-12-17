import { expect, spyOn, test } from "bun:test";
import { createHash, randomUUID } from "node:crypto";
import {
  type FileHandle,
  mkdir,
  mkdtemp,
  open,
  readdir,
  readFile,
  realpath,
  rm,
  stat,
  symlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { LinuxContainerBackend } from "#linux-backend";
import { WorkspaceSlots } from "#linux-workspace-slots";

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

interface SyncedHandle {
  readonly dev: number;
  readonly ino: number;
  readonly directory: boolean;
}

interface SyncWatch {
  readonly restore: () => void;
}

async function fileHandlePrototype(path: string): Promise<FileHandle> {
  const probe = await open(path, "r");
  const prototype = Object.getPrototypeOf(probe) as FileHandle;
  await probe.close();
  return prototype;
}

/** Watches every file-handle sync, records which handle it ran on, and keeps the real sync. */
function watchSyncs(
  prototype: FileHandle,
  synced: SyncedHandle[],
  shouldReject?: (entry: SyncedHandle) => boolean,
): SyncWatch {
  const original = Reflect.get(prototype, "sync");
  const spy = spyOn(prototype, "sync").mockImplementation(async function (this: FileHandle) {
    const info = await this.stat();
    const entry = { dev: info.dev, ino: info.ino, directory: info.isDirectory() };
    synced.push(entry);
    if (shouldReject?.(entry) === true) throw new Error("injected directory sync failure");
    await original.call(this);
  });
  return {
    restore: (): void => {
      spy.mockRestore();
    },
  };
}

function directorySyncs(
  synced: readonly SyncedHandle[],
  directory: { readonly dev: number; readonly ino: number },
): SyncedHandle[] {
  return synced.filter(
    (entry) => entry.directory && entry.dev === directory.dev && entry.ino === directory.ino,
  );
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

// Kills: a bindings commit that writes the record in place instead of renaming a
// temporary record over it — a crash mid-write would then leave a torn record the next
// read could not trust. The commit replaces the file; the record survives untouched.
test("a crash between the temporary write and the rename leaves the record untouched", async () => {
  const state = await harness({ ...pool, workspaceSync: true });
  try {
    await provision(state.root);
    const path = join(state.root, "workspaces", ".cell-slots", "bindings.json");
    let crash = false;
    const direct = new WorkspaceSlots(join(state.root, "workspaces"), slots, {
      beforeCommitRename: (): void => {
        if (crash) throw new Error("crash injected between the temporary write and the rename");
      },
    });
    await direct.allocate("donor", "slot-0");
    await mkdir(join(state.root, "workspaces", "slot-0", "workspace"), { recursive: true });
    const committed = await stat(path);
    crash = true;
    const refused = await direct.transfer("donor", "taker").catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(Error);
    expect((refused as Error).message).toContain("crash injected");
    // The committed record is untouched: the donor still holds the slot.
    expect(await bindings(state.root)).toEqual({ donor: "slot-0" });
    crash = false;
    await direct.transfer("donor", "taker");
    expect(await bindings(state.root)).toEqual({ taker: "slot-0" });
    // A rename commit lands a fresh file: the record's inode changed, an in-place write's did not.
    const rewritten = await stat(path);
    expect(rewritten.ino).not.toBe(committed.ino);
  } finally {
    await cleanup(state.root);
  }
});

// Kills: a legacy migration that failed once never retrying — the write-back must keep
// the record in its legacy shape until the migration has actually run, so the next read
// runs the migration instead of reading a holds-stripped record as migrated.
test("a legacy migration that fails is retried on the next read", async () => {
  const state = await harness({ ...pool, workspaceSync: true });
  try {
    await provision(state.root);
    const directory = join(state.root, "workspaces", ".cell-slots");
    await mkdir(directory, { recursive: true });
    const path = join(directory, "bindings.json");
    await writeFile(path, `${JSON.stringify({ bindings: { keeper: "slot-0" } })}\n`);
    let probeFails = true;
    const direct = new WorkspaceSlots(join(state.root, "workspaces"), slots, {
      quarantined: (leaseId: string): Promise<boolean> =>
        probeFails
          ? Promise.reject(new Error("quarantine state unreadable"))
          : Promise.resolve(leaseId === "keeper"),
    });
    // The first read fails the probe: the record stays fail-closed and is written back
    // in its legacy shape — no holds field — so the migration runs again on the next read.
    await direct.allocate("fresh", "slot-1");
    const afterFirst = JSON.parse(await readFile(path, "utf8")) as Record<string, unknown>;
    expect("holds" in afterFirst).toBe(false);
    expect(afterFirst["bindings"]).toEqual({ keeper: "slot-0", fresh: "slot-1" });
    // With the probe readable, the next read migrates the legacy binding into a hold.
    probeFails = false;
    await direct.allocate("other");
    expect(JSON.parse(await readFile(path, "utf8"))).toEqual({
      bindings: { fresh: "slot-1", other: "slot-2" },
      holds: { "slot-0": "keeper" },
    });
  } finally {
    await cleanup(state.root);
  }
});

// Kills: stale bindings temporary records piling up forever, and a sweep that removes
// records the committed record does not prove stale — or anything outside the slots root.
test("allocate sweeps only temporary records older than the committed record", async () => {
  const state = await harness({ ...pool, workspaceSync: true });
  try {
    await provision(state.root);
    const backend = state.backend;
    await backend.createWorkspace("lease-a", "slot-0");
    const directory = join(state.root, "workspaces", ".cell-slots");
    const path = join(directory, "bindings.json");
    const staleName = `bindings.json.${randomUUID()}`;
    const freshName = `bindings.json.${randomUUID()}`;
    await writeFile(join(directory, staleName), "stale temporary\n");
    await utimes(join(directory, staleName), new Date(0), new Date(0));
    await writeFile(join(directory, freshName), "fresh temporary\n");
    await utimes(join(directory, freshName), new Date(Date.now() + 60_000), new Date());
    await writeFile(join(directory, "bindings.json.tmp"), "not a record temporary\n");
    expect(await backend.createWorkspace("lease-b", "slot-1")).toBe(
      join(state.root, "workspaces", "slot-1", "workspace"),
    );
    const names = await readdir(directory);
    expect(names).not.toContain(staleName);
    expect(names).toContain(freshName);
    expect(names).toContain("bindings.json.tmp");
    expect(names).toContain("bindings.json");
    // Without a committed record nothing is provably stale: no temporary is removed.
    await rm(path);
    await writeFile(join(directory, staleName), "stale temporary\n");
    await utimes(join(directory, staleName), new Date(0), new Date(0));
    expect(await backend.createWorkspace("lease-c", "slot-2")).toBe(
      join(state.root, "workspaces", "slot-2", "workspace"),
    );
    expect(await readdir(directory)).toContain(staleName);
  } finally {
    await cleanup(state.root);
  }
});

// Kills: the parent-directory fsync that never ran, and a sync aimed at the wrong
// directory. The slots root is the confinement boundary, not a child of itself, so the
// confined sync refused it and the catch swallowed the refusal: the first record committed
// while the .cell-slots entry inside the root stayed unsynced. The root itself is synced
// now — the synced handle's inode is the root's — and once a record has committed, a later
// write no longer syncs it.
test("the first record write syncs the slots root itself, and a committed record stops it", async () => {
  const state = await harness({ ...pool, workspaceSync: true });
  try {
    await provision(state.root);
    const workspaces = join(state.root, "workspaces");
    const root = await stat(await realpath(workspaces));
    const synced: SyncedHandle[] = [];
    const watch = watchSyncs(await fileHandlePrototype(workspaces), synced);
    try {
      const direct = new WorkspaceSlots(workspaces, slots);
      await direct.allocate("lease-a", "slot-0");
      // The root entry must reach the disk before the first record inside it.
      expect(directorySyncs(synced, root)).toHaveLength(1);
      // A later write finds the committed record: the root entry is durable by then.
      await direct.allocate("lease-b", "slot-1");
      expect(directorySyncs(synced, root)).toHaveLength(1);
      expect(await bindings(state.root)).toEqual({ "lease-a": "slot-0", "lease-b": "slot-1" });
    } finally {
      watch.restore();
    }
  } finally {
    await cleanup(state.root);
  }
});

// Kills: a root sync that runs only once, and a swallowed sync error inside it. When the
// root's own fsync fails after the mkdir, the write must fail with nothing committed, and
// because no record committed, the next writer must perform the root sync before it commits
// — deciding from the freshly created directory instead would skip it forever after.
test("a failed root sync fails the write, and the next writer retries the sync", async () => {
  const state = await harness({ ...pool, workspaceSync: true });
  try {
    await provision(state.root);
    const workspaces = join(state.root, "workspaces");
    const root = await stat(await realpath(workspaces));
    const synced: SyncedHandle[] = [];
    let failures = 1;
    const watch = watchSyncs(await fileHandlePrototype(workspaces), synced, (entry) => {
      if (!(entry.directory && entry.dev === root.dev && entry.ino === root.ino)) return false;
      if (failures === 0) return false;
      failures -= 1;
      return true;
    });
    try {
      const direct = new WorkspaceSlots(workspaces, slots);
      const refused = await direct.allocate("lease-a", "slot-0").catch((error: unknown) => error);
      expect(refused).toBeInstanceOf(Error);
      expect((refused as Error).message).toContain("injected directory sync failure");
      expect(directorySyncs(synced, root)).toHaveLength(1);
      // Nothing was committed: the failed write stopped at the root sync, before the record.
      expect(await readdir(join(workspaces, ".cell-slots"))).toEqual([]);
      // The .cell-slots directory exists now, but no record committed: the retry syncs the
      // root again, and only then commits.
      await direct.allocate("lease-a", "slot-0");
      expect(directorySyncs(synced, root)).toHaveLength(2);
      expect(await bindings(state.root)).toEqual({ "lease-a": "slot-0" });
    } finally {
      watch.restore();
    }
  } finally {
    await cleanup(state.root);
  }
});

// Kills: a symlinked workspace root refused at the first write. The rest of the backend
// resolves a provisioned root that sits behind a symlink, so the root sync resolves it too
// and syncs the real directory instead of refusing the link.
test("a symlinked root's first write succeeds and syncs the real directory", async () => {
  const base = await realpath(await mkdtemp(join(tmpdir(), "cell-slot-root-sync-")));
  try {
    const real = join(base, "real");
    await mkdir(real);
    for (const slot of slots) await mkdir(join(real, slot));
    const link = join(base, "link");
    await symlink(real, link);
    const target = await stat(real);
    const synced: SyncedHandle[] = [];
    const watch = watchSyncs(await fileHandlePrototype(real), synced);
    try {
      const direct = new WorkspaceSlots(link, slots);
      expect((await direct.allocate("lease-a", "slot-0")).created).toBe(true);
      expect(directorySyncs(synced, target)).toHaveLength(1);
    } finally {
      watch.restore();
    }
    expect(JSON.parse(await readFile(join(real, ".cell-slots", "bindings.json"), "utf8"))).toEqual({
      bindings: { "lease-a": "slot-0" },
      holds: {},
    });
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

// Kills: a root that is not a directory being written through. A root that is a plain
// file, directly or behind a symlink, refuses the first write and commits nothing.
test("a root that is not a directory refuses the first write", async () => {
  const base = await realpath(await mkdtemp(join(tmpdir(), "cell-slot-root-sync-")));
  try {
    const file = join(base, "file");
    await writeFile(file, "not a directory\n");
    const link = join(base, "link");
    await symlink(file, link);
    for (const root of [file, link]) {
      const refused = await new WorkspaceSlots(root, slots)
        .allocate("lease-a", "slot-0")
        .catch((error: unknown) => error);
      expect(refused).toBeInstanceOf(Error);
    }
    expect((await readdir(base)).sort()).toEqual(["file", "link"]);
    expect(await readFile(file, "utf8")).toBe("not a directory\n");
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

// Kills: a corrupted holds field being read as an empty pool state — a record that
// binds a slot and holds the same slot at once is contradictory and must fail closed.
test("a contradictory holds record is refused, never read as empty", async () => {
  const state = await harness({ ...pool, workspaceSync: true });
  try {
    await provision(state.root);
    const directory = join(state.root, "workspaces", ".cell-slots");
    await mkdir(directory, { recursive: true });
    await writeFile(
      join(directory, "bindings.json"),
      `${JSON.stringify({ bindings: { "lease-a": "slot-0" }, holds: { "slot-0": "lease-a" } })}\n`,
    );
    expect(await rejectionReason(state.backend.createWorkspace("lease-b"))).toContain(
      "Invalid workspace slot binding record",
    );
    expect(await readdir(directory)).toEqual(["bindings.json"]);
  } finally {
    await cleanup(state.root);
  }
});
