import type { AcquireRequest } from "@cell/contract";

import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";

import type { ControlUnitLease } from "../src/index.js";

import { Scheduler } from "./admission-fixtures.js";
import { acquireInput, data, setup } from "./control-fixtures.js";

const high = "client";
const low = "other";
const clients = [high, low] as const;
type Client = (typeof clients)[number];

const priorityCaps = { client: 3, other: 1 } as const;
const priorities = [0, 1, 2, 3] as const;
const maxPendingPerClient = 5;
const maxPending = 8;
const seeds = [0x119, 0x2a51, 0x87ac15];
const tickMs = 10;
/** Scheduler steps a grantable acquire may still wait. One poll is all a missed wake can cost. */
const grantBoundSteps = 1;

type Regime = { readonly slots: number; readonly limit: number };
type Waiting = {
  readonly client: string;
  readonly priority: number;
  readonly deadline: number;
  /** False until a turn has passed: only a queued acquire can block a lower priority. */
  queued: boolean;
};
type Outcome = { readonly result: string; readonly detail: string };

function randomSource(initialSeed: number): (size: number) => number {
  let seed = initialSeed;
  return (size) => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return (seed >>> 16) % size;
  };
}

/** Polls like the production scheduler, so a deadline or a poll falls on every tick. */
class TickScheduler extends Scheduler {
  override wait(ms: number): Promise<void> {
    return super.wait(Math.min(ms, tickMs));
  }
}

/** Runs every microtask already due without waiting on a clock. */
function settle(): Promise<void> {
  return new Promise((resolve) => {
    setImmediate(resolve);
  });
}

class SaturatedNode implements AsyncDisposable {
  readonly outcomes = new Map<string, Outcome>();
  private readonly regime: Regime;
  private readonly random: (size: number) => number;
  private readonly scheduler = new TickScheduler();
  private readonly waiting = new Map<string, Waiting>();
  private readonly violations: string[] = [];
  private readonly f: ReturnType<typeof setup>;
  private readonly db: Database;
  private held: ControlUnitLease[] = [];
  private load = 0;
  private submitted = 0;
  private slotNames = 0;

  constructor(regime: Regime, random: (size: number) => number) {
    this.regime = regime;
    this.random = random;
    this.f = setup(({ deps }) => {
      Object.assign(deps.admission, {
        scheduler: this.scheduler,
        // Memory and CPU never bind: an acquire queued on either still blocks lower priorities.
        poolTotals: { memGiB: 100, cpuQuotaPct: 1000, slots: regime.slots },
        activeLeaseLimit: regime.limit,
        // The store holds one lease per named slot, so a reused name would be a hidden cap of one.
        selectSlot: () => `slot-${String(this.slotNames++)}`,
        maxPendingPerClient,
        maxPending,
        priorityCap: (client: string) => priorityCaps[client === high ? high : low],
        gateInputs: () => ({
          load1: this.load,
          hostMemoryAvailableGiB: 100,
          swapPct: 0,
          guardBand: "open",
        }),
      });
      deps.units.start = (lease): Promise<{ ok: true }> => {
        this.observeGrant(lease);
        return Promise.resolve({ ok: true });
      };
    });
    this.db = new Database(this.f.path, { readonly: true });
  }

  async [Symbol.asyncDispose](): Promise<void> {
    this.db.close();
    await this.f[Symbol.asyncDispose]();
  }

  private auth(input: unknown, client: string): ReturnType<typeof this.f.auth> {
    const { now } = this.f.state;
    return this.f.auth(input, { client, iat: now, exp: now + 800 });
  }

  private heldBy(client: string): number {
    return this.held.filter((lease) => lease.client === client).length;
  }

  private waitingFor(client: string): number {
    return [...this.waiting.values()].filter((entry) => entry.client === client).length;
  }

  /** Queued acquires section 3.4 item 3 counts as pending above `priority`. */
  private blockers(priority: number): [string, Waiting][] {
    const now = this.scheduler.now();
    return [...this.waiting].filter(
      ([, entry]) =>
        entry.queued &&
        entry.priority > priority &&
        now < entry.deadline &&
        this.heldBy(entry.client) < this.regime.limit,
    );
  }

  /** Runs inside the grant, where a throw would be reported as a failed start. */
  private observeGrant(lease: ControlUnitLease): void {
    const entry = this.waiting.get(lease.tag);
    if (lease.client !== entry?.client) {
      this.violations.push(`${lease.tag} granted without a waiting acquire`);
      return;
    }
    if (lease.effectivePriority !== entry.priority)
      this.violations.push(`${lease.tag} granted at priority ${String(lease.effectivePriority)}`);
    for (const [tag] of this.blockers(entry.priority))
      this.violations.push(`${lease.tag} granted past ${tag}`);
    this.waiting.delete(lease.tag);
    this.held.push(lease);
  }

  submit(client: Client, priority: AcquireRequest["priority"], waitMs: number): string {
    const tag = `request-${String(this.submitted++)}`;
    const deadline = this.scheduler.now() + waitMs;
    this.waiting.set(tag, {
      client,
      priority: Math.min(priority, priorityCaps[client]),
      deadline,
      queued: false,
    });
    const input = { ...acquireInput, client, tag, priority, waitMs, ttlS: 5 + this.random(26) };
    void this.f.plane.acquire(this.auth(input, client)).then((reply) => {
      this.waiting.delete(tag);
      if (this.scheduler.now() > deadline) this.violations.push(`${tag} settled past its deadline`);
      if (!reply.ok) this.outcomes.set(tag, { result: reply.error.code, detail: "" });
      else if (reply.data.ok) this.outcomes.set(tag, { result: "granted", detail: "" });
      else this.outcomes.set(tag, { result: reply.data.reason, detail: reply.data.detail });
    });
    return tag;
  }

  /** End a random lease, of one client if given. */
  async end(how: "release" | "preempt", client?: Client): Promise<void> {
    const candidates = this.held.filter((lease) => client === undefined || lease.client === client);
    const lease = candidates[this.random(candidates.length)];
    if (lease === undefined) return;
    this.held = this.held.filter((other) => other !== lease);
    if (how === "preempt") {
      expect(data(await this.f.plane.preempt(lease.leaseId)).preempted).toBe(true);
    } else {
      data(await this.f.plane.release(this.auth({ leaseId: lease.leaseId }, lease.client)));
    }
  }

  async endAll(client: Client): Promise<void> {
    while (this.heldBy(client) > 0) await this.end("release", client);
  }

  async expire(seconds: number): Promise<void> {
    this.f.state.now += seconds;
    this.held = this.held.filter(({ expiresAt }) => expiresAt > this.f.state.now);
    await this.f.plane.sweep();
  }

  topUp(client: Client, count: number, waitMs: number): void {
    while (this.waitingFor(client) < count) this.submit(client, 3, waitMs);
  }

  setHostGate(open: boolean): void {
    this.load = open ? 0 : 2;
    this.f.plane.wake();
  }

  /** Acquires that pass every section 3.4 check now and have time left. */
  private grantable(): string[] {
    if (this.load > 0 || this.held.length >= this.regime.slots) return [];
    return [...this.waiting]
      .filter(
        ([, entry]) =>
          this.scheduler.now() < entry.deadline &&
          this.heldBy(entry.client) < this.regime.limit &&
          this.blockers(entry.priority).length === 0,
      )
      .map(([tag]) => tag);
  }

  async tick(): Promise<void> {
    this.scheduler.advance(this.scheduler.now() + tickMs);
    await this.verify();
  }

  async tickWithinGrantBound(): Promise<void> {
    let stuck = this.grantable();
    for (let step = 0; step < grantBoundSteps; step++) {
      await this.tick();
      const still = new Set(this.grantable());
      stuck = stuck.filter((tag) => still.has(tag));
    }
    expect(stuck).toEqual([]);
  }

  async verify(): Promise<void> {
    await settle();
    for (const entry of this.waiting.values()) entry.queued = true;
    expect(this.violations).toEqual([]);
    const now = this.scheduler.now();
    expect([...this.waiting].filter(([, { deadline }]) => deadline <= now)).toEqual([]);
    expect(this.waiting.size).toBeLessThanOrEqual(maxPending);
    for (const client of clients) {
      const stored = this.db
        .query("SELECT id FROM leases WHERE state = 'active' AND client = ?")
        .all(client).length;
      expect(stored).toBe(this.heldBy(client));
      expect(stored).toBeLessThanOrEqual(this.regime.limit);
      expect(this.waitingFor(client)).toBeLessThanOrEqual(maxPendingPerClient);
    }
    expect(this.held.length).toBeLessThanOrEqual(this.regime.slots);
  }

  async drain(): Promise<void> {
    while (this.waiting.size > 0) await this.tick();
    expect(this.outcomes.size).toBe(this.submitted);
  }
}

async function randomStep(node: SaturatedNode, random: (size: number) => number): Promise<void> {
  switch (random(10)) {
    case 0:
      await node.end("release");
      break;
    case 1:
      await node.end("preempt");
      break;
    case 2:
      await node.expire(random(12));
      break;
    case 3:
      // Shut one time in four, so that waiters build up behind a host gate and race when it opens.
      node.setHostGate(random(4) !== 0);
      break;
    case 4:
    case 5:
      await node.tick();
      break;
    default:
      node.submit(
        clients[random(2)] ?? low,
        priorities[random(4)] ?? 0,
        random(5) === 0 ? 0 : tickMs * (1 + random(12)),
      );
      break;
  }
}

const backlogWaitMs = 20 * tickMs;
const measuredWaitSteps = 12;
const rounds = 6;
/** The runs are deterministic, so only a loaded runner can need this long. */
const timeoutMs = 20_000;

type Contention = { readonly steps: number; readonly result: string | undefined };

/**
 * One acquire of a lower-priority client that holds no lease, against a client that keeps more
 * acquires queued than the node has slots and takes back every slot it gives up.
 */
async function contend(
  node: SaturatedNode,
  slots: number,
  random: (size: number) => number,
): Promise<Contention> {
  const backlog = slots + 1;
  node.setHostGate(false);
  await node.endAll(low);
  for (let ended = random(slots + 1); ended > 0; ended--) await node.end("release", high);
  const backlogFirst = random(2) === 0;
  if (backlogFirst) node.topUp(high, backlog, backlogWaitMs);
  const tag = node.submit(low, priorities[random(4)] ?? 0, measuredWaitSteps * tickMs);
  if (!backlogFirst) node.topUp(high, backlog, backlogWaitMs);
  await node.verify();

  node.setHostGate(true);
  await node.verify();
  let steps = 1;
  while (!node.outcomes.has(tag) && steps <= measuredWaitSteps) {
    node.topUp(high, backlog, backlogWaitMs);
    await node.verify();
    await node.end(random(2) === 0 ? "release" : "preempt", high);
    await node.tick();
    steps++;
  }
  return { steps, result: node.outcomes.get(tag)?.result };
}

async function contendRounds(regimes: readonly Regime[]): Promise<Contention[]> {
  const measured: Contention[] = [];
  for (const { regime, seed } of seededRuns(regimes)) {
    const random = randomSource(seed);
    await using node = new SaturatedNode(regime, random);
    for (let round = 0; round < rounds; round++)
      measured.push(await contend(node, regime.slots, random));
    await node.drain();
  }
  return measured;
}

function seededRuns(regimes: readonly Regime[]): { regime: Regime; seed: number }[] {
  return regimes.flatMap((regime) => seeds.map((seed) => ({ regime, seed })));
}

async function interleave({ regime, seed }: { regime: Regime; seed: number }): Promise<string[]> {
  const random = randomSource(seed);
  await using node = new SaturatedNode(regime, random);
  for (let step = 0; step < 250; step++) {
    await randomStep(node, random);
    await node.verify();
    if (regime.limit < regime.slots && random(4) === 0) await node.tickWithinGrantBound();
  }
  await node.drain();
  return [...node.outcomes.values()].map(({ result, detail }) => `${result} ${detail}`.trim());
}

// Kills: anyAbove ignoring whether the blocking client is at its limit, clientGate skipped on re-evaluation, or an unbounded pending queue.
test(
  "seeded interleavings of two clients keep caps, deadlines, priority and a bounded wait",
  async () => {
    const seen = new Set<string>();
    for (const run of seededRuns([
      { slots: 3, limit: 2 },
      { slots: 2, limit: 1 },
      { slots: 2, limit: 2 },
      { slots: 2, limit: 3 },
    ])) {
      for (const outcome of await interleave(run)) seen.add(outcome);
    }
    // Every gate this node can close was reached, and no acquire ended any other way.
    expect([...seen].sort()).toEqual([
      "ClientQuotaExceeded ClientQuotaExceeded",
      "ConcurrencyCap AcquireQueueFull",
      "ConcurrencyCap ClientAcquireQueueFull",
      "ConcurrencyCap ConcurrencyCap",
      "LoadHigh LoadHigh",
      "granted",
    ]);
  },
  timeoutMs,
);

// Kills: anyAbove counting a client at its limit, which would let its backlog starve every lower priority.
test(
  "a limit below the slot count bounds the lower-priority client's wait",
  async () => {
    const regimes = [
      { slots: 2, limit: 1 },
      { slots: 3, limit: 2 },
      { slots: 4, limit: 2 },
    ];
    const measured = await contendRounds(regimes);
    expect(measured).toHaveLength(regimes.length * seeds.length * rounds);
    expect(
      measured.filter(({ steps, result }) => result !== "granted" || steps > grantBoundSteps),
    ).toEqual([]);
  },
  timeoutMs,
);

// Kills: leaving an acquire that a higher priority blocks queued past its deadline.
test(
  "a limit at or above the slot count still settles the lower-priority client in time",
  async () => {
    // Section 3.4 item 3 lets a pending higher priority refuse the lower one at every deadline
    // here, so the result itself is not asserted: only that there is one.
    const regimes = [
      { slots: 2, limit: 2 },
      { slots: 2, limit: 3 },
    ];
    const measured = await contendRounds(regimes);
    expect(measured).toHaveLength(regimes.length * seeds.length * rounds);
    expect(measured.filter(({ result }) => result === undefined)).toEqual([]);
  },
  timeoutMs,
);
