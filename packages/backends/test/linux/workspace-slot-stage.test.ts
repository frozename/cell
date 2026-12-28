import { WorkspaceMoveUnsettled } from "@cell/executor";
import { expect, test } from "bun:test";
import { existsSync, mkdirSync } from "node:fs";
import {
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";

import { WorkspaceSlots } from "#linux-workspace-slots";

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

// Kills: binding a slot whose stage was not cleared, clearing a slot while another is ready, or never trying it again.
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
    expect(await backend.createWorkspace("lease-b")).toBe(
      join(root, "workspaces", "slot-2", "workspace"),
    );
    // A slot that needs clearing is used only once no other is ready.
    expect(await clears(state, "slot-0")).toBe(0);
    expect(await rejectionReason(backend.createWorkspace("lease-c"))).toContain(
      "workspace slot stage could not be cleared",
    );
    expect(await clears(state, "slot-0")).toBe(1);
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

/** One clear the pool asked for, which ends only when the test ends it. */
interface HeldClear {
  readonly slot: string;
  readonly leaseId: string;
  succeed(): Promise<void>;
  fail(error?: Error): void;
}

interface Pool {
  readonly slots: WorkspaceSlots;
  readonly root: string;
  /** Every clear so far, in order. */
  readonly clears: HeldClear[];
  /** Resolves with the clear at `index` once the pool asks for it. */
  readonly clear: (index: number) => Promise<HeldClear>;
  /** A pool over the same directories, as after a restart. */
  readonly restart: () => Pool;
}

function heldPool(root: string, names: readonly string[]): Pool {
  const clears: HeldClear[] = [];
  const slots = new WorkspaceSlots(root, names, {
    clearStage: async (directory, leaseId): Promise<void> => {
      const end = Promise.withResolvers<undefined>();
      clears.push({
        slot: basename(directory),
        leaseId,
        succeed: async () => {
          await rm(join(directory, ".stage"), { recursive: true });
          end.resolve(undefined);
        },
        fail: (error = new Error("clear failed")) => {
          end.reject(error);
        },
      });
      await end.promise;
    },
  });
  return {
    slots,
    root,
    clears,
    clear: async (index): Promise<HeldClear> => {
      for (let waited = 0; waited < 5000; waited += 1) {
        const held = clears[index];
        if (held !== undefined) return held;
        await Bun.sleep(1);
      }
      throw new Error(`clear ${String(index)} never started`);
    },
    restart: (): Pool => heldPool(root, names),
  };
}

/** Runs the body over a pool of `names`, whose `leftover` slots hold a staged batch. */
async function withPool(
  names: readonly string[],
  leftover: readonly string[],
  body: (pool: Pool) => Promise<void>,
): Promise<void> {
  const root = await realpath(await mkdtemp(join(tmpdir(), "cell-slot-stage-")));
  try {
    for (const name of names) await mkdir(join(root, name));
    for (const name of leftover)
      await mkdir(join(root, name, ".stage", "batch"), { recursive: true });
    await body(heldPool(root, names));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

/** Fails instead of hanging when the work waits for a clear the test still holds. */
async function prompt<T>(work: Promise<T>, withinMs = 2000): Promise<T> {
  const late = Promise.withResolvers<T>();
  const timer = setTimeout(() => {
    late.reject(new Error("held up by a clear"));
  }, withinMs);
  try {
    return await Promise.race([work, late.promise]);
  } finally {
    clearTimeout(timer);
  }
}

/** True when the work has not ended after a while in which unblocked work would. */
async function waits(work: Promise<unknown>): Promise<boolean> {
  const ended = work.then(
    () => false,
    () => false,
  );
  return await Promise.race([ended, Bun.sleep(100).then(() => true)]);
}

async function boundSlot(work: ReturnType<WorkspaceSlots["allocate"]>): Promise<string> {
  return (await work).binding.slot;
}

// Kills: holding the pool's queue while a stage is cleared.
test("clearing one slot holds up no binding, lookup, hold or release of another", async () => {
  await withPool(slots, ["slot-0"], async ({ slots: pool, clear, clears }) => {
    const first = pool.allocate("lease-a", "slot-0");
    const held = await clear(0);
    expect(held).toMatchObject({ slot: "slot-0", leaseId: "lease-a" });
    expect(await prompt(boundSlot(pool.allocate("lease-b")))).toBe("slot-1");
    expect((await prompt(pool.binding("lease-b")))?.slot).toBe("slot-1");
    await prompt(pool.hold("lease-b"));
    expect(await prompt(pool.heldSlot("lease-b"))).toBe("slot-1");
    expect(await prompt(boundSlot(pool.allocate("lease-c", "slot-2")))).toBe("slot-2");
    await prompt(pool.forget("lease-c"));
    await prompt(pool.releaseHold("lease-b"));
    expect(await prompt(boundSlot(pool.allocate("lease-d")))).toBe("slot-1");
    await held.succeed();
    expect(await boundSlot(first)).toBe("slot-0");
    expect(clears).toHaveLength(1);
  });
});

// Kills: handing a slot out, or launching a second clear, while its stage is being cleared.
test("bindings that need a slot being cleared wait for it and share its outcome", async () => {
  await withPool(["slot-0"], ["slot-0"], async ({ slots: pool, clear, clears }) => {
    const first = pool.allocate("lease-a");
    const held = await clear(0);
    const others = [pool.allocate("lease-b"), pool.allocate("lease-c", "slot-0")];
    const reasons = Promise.all(others.map(rejectionReason));
    expect(await waits(reasons)).toBe(true);
    await held.succeed();
    expect(await boundSlot(first)).toBe("slot-0");
    expect(await reasons).toEqual([
      "Error: workspace slot pool is exhausted",
      "Error: workspace slot is already bound to another lease",
    ]);
    expect(clears).toHaveLength(1);
  });
});

// Kills: binding after a failed clear, retrying it for every waiting lease, or keeping the slot reserved afterwards.
test("a failed clear refuses the slot to every binding that waited, and a later one tries again", async () => {
  await withPool(["slot-0"], ["slot-0"], async ({ slots: pool, root, clear, clears }) => {
    const refused = Promise.all(
      [pool.allocate("lease-a"), pool.allocate("lease-b"), pool.allocate("lease-c", "slot-0")].map(
        rejectionReason,
      ),
    );
    const held = await clear(0);
    expect(await waits(refused)).toBe(true);
    held.fail();
    const reason = "Error: workspace slot stage could not be cleared";
    expect(await refused).toEqual([reason, reason, reason]);
    expect(clears).toHaveLength(1);
    expect(await pool.binding("lease-a")).toBeUndefined();
    expect(await readdir(join(root, "slot-0", ".stage"))).toEqual(["batch"]);
    const again = pool.allocate("lease-b");
    await (await clear(1)).succeed();
    expect(await boundSlot(again)).toBe("slot-0");
  });
});

// Kills: binding a slot whose clear reported success but left something behind.
test("a clear that leaves the stage in place does not bind the slot", async () => {
  await withPool(["slot-0"], ["slot-0"], async ({ root }) => {
    const pool = new WorkspaceSlots(root, ["slot-0"], {
      clearStage: (): Promise<void> => Promise.resolve(),
    });
    expect(await rejectionReason(pool.allocate("lease-a"))).toBe(
      "Error: workspace slot stage could not be cleared",
    );
    expect(await pool.binding("lease-a")).toBeUndefined();
  });
});

// Kills: trying a slot whose clear failed before another that also needs clearing, or clearing one slot for two leases.
test("concurrent bindings clear different slots, and a failed one moves on", async () => {
  await withPool(slots, slots, async ({ slots: pool, clear }) => {
    const first = pool.allocate("lease-a");
    const failing = await clear(0);
    const second = pool.allocate("lease-b");
    const other = await clear(1);
    expect([failing.slot, other.slot]).toEqual(["slot-0", "slot-1"]);
    failing.fail();
    const next = await clear(2);
    expect(next).toMatchObject({ slot: "slot-2", leaseId: "lease-a" });
    await next.succeed();
    expect(await boundSlot(first)).toBe("slot-2");
    await other.succeed();
    expect(await boundSlot(second)).toBe("slot-1");
  });
});

// Kills: forgetting between binds that a slot's clear failed, so every bind waits for it again while another could be cleared.
test("a slot whose clear failed is tried after the others that need clearing", async () => {
  await withPool(["slot-0", "slot-1"], ["slot-0", "slot-1"], async ({ slots: pool, clear }) => {
    const refused = rejectionReason(pool.allocate("lease-a", "slot-0"));
    (await clear(0)).fail();
    expect(await refused).toBe("Error: workspace slot stage could not be cleared");
    const next = pool.allocate("lease-b");
    const held = await clear(1);
    expect(held.slot).toBe("slot-1");
    await held.succeed();
    expect(await boundSlot(next)).toBe("slot-1");
  });
});

// Kills: keeping the slot or the lease reserved when the binding cannot be written after a clear.
test("a binding that cannot be recorded after a clear leaves the slot to the next one", async () => {
  await withPool(["slot-0"], ["slot-0"], async ({ root }) => {
    const cleared = Promise.withResolvers<undefined>();
    let writes = 0;
    const pool = new WorkspaceSlots(root, ["slot-0"], {
      clearStage: async (directory): Promise<void> => {
        await cleared.promise;
        await rm(join(directory, ".stage"), { recursive: true });
      },
      beforeCommitRename: (): void => {
        writes += 1;
        if (writes === 1) throw new Error("write failed");
      },
    });
    const first = rejectionReason(pool.allocate("lease-a"));
    const second = pool.allocate("lease-b");
    expect(await waits(second)).toBe(true);
    cleared.resolve(undefined);
    expect(await first).toBe("Error: write failed");
    expect(await prompt(boundSlot(second))).toBe("slot-0");
    expect(await prompt(pool.binding("lease-a"))).toBeUndefined();
  });
});

// Kills: letting a clear in progress delay a release or the bind that takes the released slot.
test("a slot released during a clear can be bound at once", async () => {
  await withPool(["slot-0", "slot-1"], ["slot-0"], async ({ slots: pool, clear }) => {
    expect(await boundSlot(pool.allocate("lease-a"))).toBe("slot-1");
    const clearing = pool.allocate("lease-b");
    const held = await clear(0);
    await prompt(pool.forget("lease-a"));
    expect(await prompt(boundSlot(pool.allocate("lease-c")))).toBe("slot-1");
    await held.succeed();
    expect(await boundSlot(clearing)).toBe("slot-0");
  });
});

// Kills: a release, hold, lookup, transfer or repeated bind of a lease acting before the bind it follows, which would leave the slot bound to a released lease.
test("operations on a lease being bound keep their order", async () => {
  await withPool(slots, ["slot-0"], async ({ slots: pool, clear }) => {
    const bound = pool.allocate("lease-a", "slot-0");
    const held = await clear(0);
    const lookup = pool.binding("lease-a");
    const repeated = pool.allocate("lease-a");
    const forgotten = pool.forget("lease-a");
    const after = forgotten.then(() => pool.binding("lease-a"));
    expect(await waits(Promise.race([lookup, repeated, forgotten]))).toBe(true);
    await held.succeed();
    expect((await bound).created).toBe(true);
    expect((await lookup)?.slot).toBe("slot-0");
    expect(await repeated).toMatchObject({ binding: { slot: "slot-0" }, created: false });
    expect(await after).toBeUndefined();
    expect(await boundSlot(pool.allocate("lease-b", "slot-0"))).toBe("slot-0");
  });
  await withPool(slots, ["slot-0"], async ({ slots: pool, root, clear }) => {
    expect(await boundSlot(pool.allocate("donor", "slot-1"))).toBe("slot-1");
    await mkdir(join(root, "slot-1", "workspace"));
    const adopter = pool.allocate("adopter", "slot-0");
    const held = await clear(0);
    const moved = pool.transfer("donor", "adopter");
    expect(await waits(moved)).toBe(true);
    await held.succeed();
    expect(await boundSlot(adopter)).toBe("slot-0");
    expect((await moved).slot).toBe("slot-1");
    expect(await pool.binding("donor")).toBeUndefined();
    expect(await boundSlot(pool.allocate("lease-b", "slot-0"))).toBe("slot-0");
  });
});

// Kills: a transfer that waits for its donor and keeps its place for the donor alone, so that a later
// operation of the adopter runs before it.
test("operations on an adopter stay behind a transfer that waits for its donor", async () => {
  await withPool(slots, ["slot-0"], async ({ root }) => {
    const cleared = Promise.withResolvers<undefined>();
    let writes = 0;
    const pool = new WorkspaceSlots(root, slots, {
      clearStage: async (directory): Promise<void> => {
        await cleared.promise;
        await rm(join(directory, ".stage"), { recursive: true });
      },
      // The third record is that of the donor's bind, after those of the two others. Its lease then has a workspace to give.
      beforeCommitRename: (): void => {
        writes += 1;
        if (writes === 3) mkdirSync(join(root, "slot-0", "workspace"));
      },
    });
    expect(await boundSlot(pool.allocate("adopter", "slot-1"))).toBe("slot-1");
    const donor = pool.allocate("donor", "slot-0");
    const moved = pool.transfer("donor", "adopter");
    const lookup = pool.binding("adopter");
    const repeated = pool.allocate("adopter");
    const forgotten = pool.forget("adopter");
    expect(await waits(Promise.race([donor, moved, lookup, repeated, forgotten]))).toBe(true);
    // Another lease does not wait for them.
    expect(await prompt(boundSlot(pool.allocate("lease-b", "slot-2")))).toBe("slot-2");
    cleared.resolve(undefined);
    expect((await prompt(moved)).slot).toBe("slot-0");
    expect((await prompt(lookup))?.slot).toBe("slot-0");
    expect(await prompt(repeated)).toMatchObject({ binding: { slot: "slot-0" }, created: false });
    await prompt(forgotten);
    expect(await pool.binding("adopter")).toBeUndefined();
    expect(await pool.binding("donor")).toBeUndefined();
  });
});

// Kills: recording a binding before its stage is cleared, which a restart would then trust.
test("a restart during a clear finds the slot unbound and clears it again", async () => {
  await withPool(["slot-0"], ["slot-0"], async (pool) => {
    const interrupted = rejectionReason(pool.slots.allocate("lease-a"));
    const held = await pool.clear(0);
    const restarted = pool.restart();
    expect(await restarted.slots.binding("lease-a")).toBeUndefined();
    const again = restarted.slots.allocate("lease-b");
    await (await restarted.clear(0)).succeed();
    expect(await boundSlot(again)).toBe("slot-0");
    held.fail();
    expect(await interrupted).toBe("Error: workspace slot stage could not be cleared");
    expect((await restarted.slots.binding("lease-b"))?.slot).toBe("slot-0");
  });
});

// Kills: letting an operation that waited for a bind re-enter the queue behind later operations of its lease.
test("a waiting operation keeps its place when other leases have work queued", async () => {
  await withPool(slots, ["slot-0"], async ({ root }) => {
    const cleared = Promise.withResolvers<undefined>();
    const queued = Promise.withResolvers<Promise<unknown>>();
    let writes = 0;
    const pool = new WorkspaceSlots(root, slots, {
      clearStage: async (directory): Promise<void> => {
        await cleared.promise;
        await rm(join(directory, ".stage"), { recursive: true });
      },
      // The first record written is that of the first bind, which the operations below follow.
      beforeCommitRename: (): void => {
        writes += 1;
        if (writes > 1) return;
        const others = ["lease-b", "lease-c", "lease-d"].map((id) => pool.binding(id));
        queued.resolve(Promise.all([...others, pool.forget("lease-a")]));
      },
    });
    const early = [
      pool.allocate("lease-a", "slot-0"),
      pool.forget("lease-a"),
      pool.allocate("lease-a", "slot-0"),
    ];
    expect(await waits(Promise.race(early))).toBe(true);
    cleared.resolve(undefined);
    await prompt(Promise.all(early));
    await prompt(queued.promise);
    expect(await pool.binding("lease-a")).toBeUndefined();
  });
});

// Kills: running a call for another lease before an earlier call when no clear is in progress.
test("operations of different leases keep their call order when no clear is in progress", async () => {
  await withPool(["slot-0"], [], async ({ slots: pool }) => {
    const calls = [
      pool.allocate("lease-a", "slot-0"),
      pool.forget("lease-a"),
      pool.allocate("lease-b", "slot-0"),
    ];
    await prompt(Promise.all(calls));
    expect((await pool.binding("lease-b"))?.slot).toBe("slot-0");
  });
});

/** The outcome of an operation in a form two runs can be compared by. */
async function outcomeOf(work: Promise<unknown>): Promise<string> {
  return await work.then(
    (value) => (value === undefined ? "done" : JSON.stringify(value)),
    (error: unknown) => String(error),
  );
}

/** A repeatable source of integers below `limit`. */
type Draw = (limit: number) => number;

function seeded(seed: number): Draw {
  let state = seed;
  return (limit) => {
    state = (Math.imul(state, 1_103_515_245) + 12_345) >>> 0;
    return (state >>> 8) % limit;
  };
}

interface Expected {
  state: "bound" | "held" | "unbound";
  /** Whether each clear made for this lease succeeds, in the order the clears are expected. */
  readonly clears: boolean[];
}

/**
 * Leases that each use their own slot, so what an operation gives depends only on the earlier
 * operations of its lease, however the leases interleave.
 */
class Interleaving {
  readonly pool: WorkspaceSlots;
  readonly unplanned: string[] = [];
  private readonly clearing = new Set<string>();
  private readonly draw: Draw;
  private readonly leases: Map<string, Expected>;

  constructor(root: string, names: readonly string[], draw: Draw) {
    this.draw = draw;
    this.leases = new Map(names.map((name) => [name, { state: "unbound", clears: [] }]));
    this.pool = new WorkspaceSlots(root, names, {
      clearStage: async (directory, leaseId): Promise<void> => {
        this.clearing.add(leaseId);
        await this.clear(directory, leaseId).finally(() => this.clearing.delete(leaseId));
      },
      // A slot being bound has an empty stage; filled here, its next bind has to clear it again.
      beforeCommitRename: (): void => {
        for (const name of names)
          if (!this.clearing.has(name) && existsSync(join(root, name, ".stage")))
            mkdirSync(join(root, name, ".stage", "batch"), { recursive: true });
      },
    });
  }

  private at(name: string): Expected {
    const lease = this.leases.get(name);
    if (lease === undefined) throw new Error("unknown lease");
    return lease;
  }

  private async clear(directory: string, name: string): Promise<void> {
    const succeeds = this.at(name).clears.shift();
    if (succeeds === undefined) this.unplanned.push(name);
    await Bun.sleep(this.draw(4));
    if (succeeds !== true) throw new Error("clear failed");
    await rm(join(directory, ".stage"), { recursive: true });
  }

  private bind(name: string): [Promise<unknown>, string] {
    const lease = this.at(name);
    const work = this.pool
      .allocate(name, name)
      .then(({ binding, created }) => [binding.slot, created]);
    if (lease.state === "bound") return [work, JSON.stringify([name, false])];
    if (lease.state === "held")
      return [work, "Error: workspace slot is held by a quarantined tree"];
    const succeeds = this.draw(4) > 0;
    lease.clears.push(succeeds);
    if (!succeeds) return [work, "Error: workspace slot stage could not be cleared"];
    lease.state = "bound";
    return [work, JSON.stringify([name, true])];
  }

  /** Never moves anything, because no lease has a workspace directory, and reports why. */
  private transfer(donor: string, adopter: string): [Promise<unknown>, string] {
    return [
      this.pool.transfer(donor, adopter),
      this.at(donor).state === "bound"
        ? "Error: donor workspace directory is missing"
        : "Error: donor lease has no workspace slot binding",
    ];
  }

  /** Starts one operation and returns it with the outcome its lease's call order gives. */
  start(): [Promise<unknown>, string] {
    const names = [...this.leases.keys()];
    const name = names[this.draw(names.length)] ?? "";
    const lease = this.at(name);
    const { state } = lease;
    switch (this.draw(8)) {
      case 0:
      case 1:
        if (state === "bound") lease.state = "unbound";
        return [this.pool.forget(name), "done"];
      case 2:
        if (state === "bound") lease.state = "held";
        return [this.pool.hold(name), "done"];
      case 3:
        if (state === "held") lease.state = "unbound";
        return [this.pool.releaseHold(name), "done"];
      case 4:
        return [
          this.pool.binding(name).then((binding) => binding?.slot),
          state === "bound" ? JSON.stringify(name) : "done",
        ];
      case 5:
        return this.transfer(name, names.find((other) => other !== name) ?? "");
      default:
        return this.bind(name);
    }
  }
}

// Kills: any order of waiting operations that differs from their lease's call order, blocks for good, or lets a failure reach later operations; and keeping a lease's place after its operations end.
test("random interleavings give each lease the outcomes of its call order", async () => {
  const draw = seeded(20_260_726);
  for (let round = 0; round < 40; round += 1)
    await withPool(slots, slots, async ({ root }) => {
      const run = new Interleaving(root, slots, draw);
      const outcomes: Promise<string>[] = [];
      const expected: string[] = [];
      for (let count = 0; count < 40; count += 1) {
        const [work, outcome] = run.start();
        outcomes.push(outcomeOf(work));
        expected.push(outcome);
        if (draw(3) === 0) await Bun.sleep(draw(3));
      }
      expect(await prompt(Promise.all(outcomes), 15_000)).toEqual(expected);
      expect(run.unplanned).toEqual([]);
      expect(Reflect.get(run.pool, "leaving")).toEqual(new Map());
    });
}, 30_000);

// Kills: using a slot again while the helper that cleared it may still run, keeping any other slot out of use, or keeping the slot so after a restart.
test("a slot whose helper's end is unconfirmed stays out of use until a restart", async () => {
  await withPool(["slot-0", "slot-1"], ["slot-0", "slot-1"], async (pool) => {
    const reason = "Error: workspace slot is out of use because its stage helper may still run";
    const first = rejectionReason(pool.slots.allocate("lease-a", "slot-0"));
    const waiting = rejectionReason(pool.slots.allocate("lease-b", "slot-0"));
    (await pool.clear(0)).fail(new WorkspaceMoveUnsettled("exit not confirmed"));
    expect(await first).toBe(reason);
    expect(await waiting).toBe(reason);
    // The stage is gone, so nothing but the unconfirmed end keeps the slot from being bound.
    await rm(join(pool.root, "slot-0", ".stage"), { recursive: true });
    expect(await rejectionReason(pool.slots.allocate("lease-a", "slot-0"))).toBe(reason);
    const other = pool.slots.allocate("lease-a");
    const held = await pool.clear(1);
    expect(held.slot).toBe("slot-1");
    await held.succeed();
    expect(await boundSlot(other)).toBe("slot-1");
    expect(await rejectionReason(pool.slots.allocate("lease-b"))).toBe(reason);
    expect(await boundSlot(pool.restart().slots.allocate("lease-b"))).toBe("slot-0");
  });
});
