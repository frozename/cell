import type { DependencyInputs } from "@cell/executor";

import { InputSlots, runPrepare } from "@cell/executor";
import { expect, test } from "bun:test";

import { DEFAULT_INPUT_SLOT_LIMITS } from "#prepare-input-slots";

import { inputs } from "./fixture.js";
import { scenario } from "./run-fakes.js";

const empty = { held: 0, clients: 0, waiting: 0 };
const live = (): AbortSignal => new AbortController().signal;

/** Asks for a slot and records its label once it is granted. */
function ask(
  slots: InputSlots,
  client: string,
  granted: string[],
  signal = live(),
): Promise<() => void> {
  return slots.acquire(client, signal).then((release) => {
    granted.push(client);
    return release;
  });
}

const settle = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

// Kills: a default without a limit, or one that lets a client hold every slot of the node.
test("by default a client may hold only a part of the node's slots", () => {
  expect(DEFAULT_INPUT_SLOT_LIMITS).toEqual({ perClient: 2, perNode: 6 });
});

// Kills: ignoring either limit, or letting a client's waiters hold back a later one of another.
test("a client at its limit waits without delaying another client", async () => {
  const slots = new InputSlots({ perClient: 2, perNode: 3 });
  const granted: string[] = [];
  const own = Array.from({ length: 5 }, () => ask(slots, "a", granted));
  const other = ask(slots, "b", granted);
  const third = ask(slots, "c", granted);
  await settle();
  expect(granted).toEqual(["a", "a", "b"]);
  expect(slots.state).toEqual({ held: 3, clients: 2, waiting: 4 });
  // The node is full, so the next free slot goes to the client below its own limit.
  (await other)();
  await settle();
  expect(granted).toEqual(["a", "a", "b", "c"]);
  (await third)();
  for (const release of own) (await release)();
  expect(granted).toHaveLength(7);
  expect(slots.state).toEqual(empty);
});

// Kills: granting free slots in any order but that in which they were asked for.
test("clients below their limits are served in the order they asked", async () => {
  const slots = new InputSlots({ perClient: 1, perNode: 1 });
  const granted: string[] = [];
  const asked = ["a", "a", "b", "c", "b"].map((client) => ask(slots, client, granted));
  for (const release of asked) (await release)();
  expect(granted).toEqual(["a", "a", "b", "c", "b"]);
  expect(slots.state).toEqual(empty);
});

// Kills: counting a slot free twice when its holder releases it again.
test("a second release of a slot does nothing", async () => {
  const slots = new InputSlots({ perClient: 1, perNode: 2 });
  const release = await slots.acquire("a", live());
  release();
  const next = await slots.acquire("a", live());
  release();
  expect(slots.state).toEqual({ held: 1, clients: 1, waiting: 0 });
  next();
  expect(slots.state).toEqual(empty);
});

// Kills: leaving an aborted waiter in line, granting it a slot, or taking a slot back from a
// holder whose signal is aborted before it releases.
test("an aborted waiter leaves the line and an aborted holder keeps its slot", async () => {
  const slots = new InputSlots({ perClient: 1, perNode: 1 });
  const granted: string[] = [];
  const holder = new AbortController();
  const waiter = new AbortController();
  const release = await ask(slots, "a", granted, holder.signal);
  const waiting = ask(slots, "b", granted, waiter.signal).catch((error: unknown) => error);
  const last = ask(slots, "c", granted);
  waiter.abort("lease_invalid");
  expect(await waiting).toEqual(new Error("lease_invalid"));
  holder.abort("lease_invalid");
  expect(slots.state).toEqual({ held: 1, clients: 1, waiting: 1 });
  release();
  (await last)();
  expect(granted).toEqual(["a", "c"]);
  expect(slots.state).toEqual(empty);
  const refused = await slots.acquire("d", waiter.signal).catch((error: unknown) => error);
  expect(refused).toEqual(new Error("lease_invalid"));
  expect(slots.state).toEqual(empty);
});

const invalid = { code: "lease_invalid", sshExit: 65, message: "Invalid lease" } as const;

// Kills: keeping a slot after a success, a refusal, a failed read or an ended lease.
test.each([
  ["success", (): void => undefined, { ok: true }],
  [
    "a refusal",
    ({ preparer }: ReturnType<typeof scenario>): void => {
      preparer.dependencyInputs = { ...inputs, rootManifest: null };
    },
    { ok: false, error: { code: "reject", message: "Root package.json is missing" } },
  ],
  [
    "a failed read",
    ({ preparer }: ReturnType<typeof scenario>): void => {
      preparer.onReadInputs = (): void => {
        throw new Error("read failed");
      };
    },
    { ok: false, error: { code: "unavailable" } },
  ],
  [
    "a lease that ends during the read",
    ({ lease, preparer }: ReturnType<typeof scenario>): void => {
      preparer.onReadInputs = (): void => {
        lease.error = invalid;
      };
    },
    { ok: false, error: invalid },
  ],
] as const)("a prepare gives its slot back after %s", async (_label, arrange, expected) => {
  const f = scenario();
  arrange(f);
  const held: number[] = [];
  const read = f.preparer.readInputs.bind(f.preparer);
  f.preparer.readInputs = async (signal): Promise<DependencyInputs> => {
    held.push(f.ctx.slots.state.held);
    return await read(signal);
  };
  expect(await runPrepare(f.ctx)).toMatchObject(expected);
  expect(held).toEqual([1]);
  expect(f.ctx.slots.state).toEqual(empty);
});

// Kills: holding a slot while the dependency tree is filled, which can take minutes.
test("a prepare holds no slot while it fills", async () => {
  const { ctx, preparer } = scenario();
  const states: unknown[] = [];
  preparer.onFill = (): Promise<typeof preparer.outcome> => {
    states.push(ctx.slots.state);
    return Promise.resolve(preparer.outcome);
  };
  expect(await runPrepare(ctx)).toMatchObject({ ok: true });
  expect(states).toEqual([empty]);
});

// Kills: reading inputs without a slot, or a lease that ends in line reading them or keeping a
// place.
test("a prepare waits for its slot before it reads and leaves the line with its lease", async () => {
  const { calls, controller, ctx, lease } = scenario();
  const slots = new InputSlots({ perClient: 1, perNode: 2 });
  const release = await slots.acquire(ctx.client, live());
  const waiting = runPrepare({ ...ctx, slots });
  await settle();
  expect(calls).toEqual([]);
  expect(slots.state).toEqual({ held: 1, clients: 1, waiting: 1 });
  const other = scenario();
  expect(await runPrepare({ ...other.ctx, client: "client-b", slots })).toMatchObject({ ok: true });
  lease.error = invalid;
  controller.abort("lease_invalid");
  expect(await waiting).toEqual({ ok: false, error: invalid });
  expect(calls).toEqual([]);
  release();
  expect(slots.state).toEqual(empty);
});

// Kills: a slot that is never passed on, so that prepares of one client block each other.
test("many prepares of one client all complete, no more than its limit at once", async () => {
  const slots = new InputSlots();
  let most = 0;
  const results = await Promise.all(
    Array.from({ length: 20 }, async (_, index) => {
      const { ctx, preparer } = scenario();
      preparer.onReadInputs = (): void => {
        most = Math.max(most, slots.state.held);
      };
      return await runPrepare({ ...ctx, slots, leaseId: `lease-${String(index)}` });
    }),
  );
  expect(results.every(({ ok }) => ok)).toBe(true);
  expect(most).toBe(DEFAULT_INPUT_SLOT_LIMITS.perClient);
  expect(slots.state).toEqual(empty);
});
