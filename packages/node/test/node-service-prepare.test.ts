import type { PrepareNetwork } from "@cell/executor";

import { decodeDataPlaneError, HelloResponseSchema, PrepareResponseSchema } from "@cell/contract";
import { derivePrepareNamespace } from "@cell/executor";
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";

import { createNodeService } from "../src/index.js";
import { acquireInput } from "./control-fixtures.js";
import { built, failedFill, FakeDependencyPreparer, prepareArgs } from "./dependency-fakes.js";
import { temporaryDatabase } from "./fixtures.js";
import {
  configure,
  exchange,
  lease,
  ready,
  refused,
  run,
  type ServiceConfig,
  setup,
} from "./node-service-fixture.js";

function allowFetch(f: ServiceConfig): FakeDependencyPreparer {
  const fake = new FakeDependencyPreparer();
  f.controls.dependencies = fake;
  f.controls.classPrepareNetwork = "registry";
  f.controls.dataPlanePrepareNetwork = "registry";
  return fake;
}

function quarantineRows(path: string): unknown[] {
  using db = new Database(path);
  return db.query("SELECT * FROM dependency_quarantine").all();
}

// Kills: trusting the request digest.
test("prepare rejects a mismatched lockfile digest", async () => {
  await using f = await setup();
  const fake = allowFetch(f);
  const grant = await lease(f.service, f);
  await ready(f.service, grant);
  const reply = await exchange(f.service, grant, "prepare", {
    ...prepareArgs,
    lockfileDigest: "0".repeat(64),
  });
  refused(reply, "reject");
  expect(reply.stderr).toContain("@@SANDBOX-ERR reject ");
  expect(fake.calls).toEqual(["readInputs"]);
});

// Kills: checking the toolchain after reading inputs, or not at all.
test("prepare rejects an unverified Bun version before reading inputs", async () => {
  await using f = await setup();
  const fake = allowFetch(f);
  const grant = await lease(f.service, f);
  await ready(f.service, grant);
  const reply = await exchange(f.service, grant, "prepare", { ...prepareArgs, bun: "9.9.9" });
  expect(reply.sshExit).toBe(69);
  expect(decodeDataPlaneError(reply.stderr, reply.sshExit)).toMatchObject({ code: "tool_missing" });
  expect(fake.calls).toEqual([]);
});

// Kills: reordering readiness and the tool check.
test("prepare refuses an unready workspace before checking the Bun version", async () => {
  await using f = await setup();
  const fake = allowFetch(f);
  const grant = await lease(f.service, f);
  refused(await exchange(f.service, grant, "prepare", prepareArgs), "unavailable");
  refused(
    await exchange(f.service, grant, "prepare", { ...prepareArgs, bun: "9.9.9" }),
    "unavailable",
  );
  expect(fake.calls).toEqual([]);
});

// Kills: non-exclusive prepare.
test("prepare conflicts with exec in both directions", async () => {
  await using f = await setup();
  const fake = allowFetch(f);
  const grant = await lease(f.service, f);
  await ready(f.service, grant);
  const execHold = Promise.withResolvers<undefined>();
  f.controls.spawnHold = execHold;
  const running = run(f.service, grant);
  try {
    await f.controls.spawned.promise;
    refused(await exchange(f.service, grant, "prepare", prepareArgs), "unavailable");
    expect(fake.calls).toEqual([]);
  } finally {
    execHold.resolve(undefined);
    expect((await running).sshExit).toBe(7);
  }

  await ready(f.service, grant);
  const fillHold = Promise.withResolvers<typeof built>();
  fake.onFill = (): Promise<typeof built> => fillHold.promise;
  const preparing = exchange(f.service, grant, "prepare", prepareArgs);
  try {
    expect(await Promise.race([fake.filling.promise, preparing])).toBeInstanceOf(AbortSignal);
    const reply = await run(f.service, grant, "after-exec");
    refused(reply, "unavailable");
    expect(f.controls.received).toHaveLength(1);
  } finally {
    fillHold.resolve(built);
    await preparing;
  }
  expect((await preparing).sshExit).toBe(0);
});

// Kills: accepting client-supplied cache identity.
test.each(["cacheKey", "namespace"])("prepare rejects the caller's %s", async (key) => {
  await using f = await setup();
  const fake = allowFetch(f);
  const grant = await lease(f.service, f);
  await ready(f.service, grant);
  refused(
    await exchange(f.service, grant, "prepare", { ...prepareArgs, [key]: "a".repeat(64) }),
    "reject",
  );
  expect(fake.calls).toEqual([]);
});

// Kills: refilling on a warm hit, or re-exposing the mounted tree.
test("cold prepare fills once and a warm hit keeps the mounted tree", async () => {
  await using f = await setup();
  const fake = allowFetch(f);
  fake.onFill = async (): Promise<typeof built> => {
    await Bun.sleep(25);
    return built;
  };
  const grant = await lease(f.service, f);
  await ready(f.service, grant);
  const miss = await exchange(f.service, grant, "prepare", prepareArgs);
  expect(miss).toMatchObject({ sshExit: 0, stderr: "" });
  const first = PrepareResponseSchema.parse(JSON.parse(miss.stdout.toString()));
  expect(first.hit).toBe(false);
  expect(first.secs).toBeGreaterThanOrEqual(0.02);
  expect(fake.calls).toEqual(["readInputs", "suspend", "fill", "expose"]);
  const hit = await exchange(f.service, grant, "prepare", prepareArgs);
  expect(hit).toMatchObject({ sshExit: 0, stderr: "" });
  const second = PrepareResponseSchema.parse(JSON.parse(hit.stdout.toString()));
  expect(second).toMatchObject({ hit: true, cacheKey: first.cacheKey });
  expect(second.secs).toBeLessThan(0.2);
  expect(fake.calls.slice(4)).toEqual(["readInputs", "checkEntry"]);
});

// Kills: allocating a new tuple lock set for each runtime instead of sharing it across leases.
test("a second lease waits for the first fill of the same authenticated tuple", async () => {
  using database = temporaryDatabase();
  const f = configure(database.path);
  const producer = allowFetch(f);
  let slot = 0;
  f.deps.admission.poolTotals.slots = 2;
  f.deps.admission.activeLeaseLimit = 2;
  f.deps.admission.selectSlot = (): string => `slot-${String(++slot)}`;
  const service = await createNodeService(f.deps);
  const hold = Promise.withResolvers<typeof built>();
  producer.onFill = (): Promise<typeof built> => hold.promise;
  try {
    const first = await lease(service, f);
    const consumer = allowFetch(f);
    const second = await lease(service, f);
    await ready(service, first);
    await ready(service, second);
    const filling = exchange(service, first, "prepare", prepareArgs);
    try {
      expect(await Promise.race([producer.filling.promise, filling])).toBeInstanceOf(AbortSignal);
      const waiting = exchange(service, second, "prepare", prepareArgs);
      try {
        await Promise.race([consumer.reading.promise, waiting]);
        await Bun.sleep(0);
        expect(consumer.calls).toEqual(["readInputs"]);
      } finally {
        hold.resolve(built);
        await waiting;
      }
      const miss = await filling;
      const hit = await waiting;
      expect(miss.sshExit).toBe(0);
      expect(hit.sshExit).toBe(0);
      const published = PrepareResponseSchema.parse(JSON.parse(miss.stdout.toString()));
      expect(published.hit).toBe(false);
      expect(PrepareResponseSchema.parse(JSON.parse(hit.stdout.toString()))).toMatchObject({
        hit: true,
        cacheKey: published.cacheKey,
      });
      expect(consumer.calls).toEqual(["readInputs", "checkEntry", "expose"]);
    } finally {
      hold.resolve(built);
      await filling;
    }
  } finally {
    await service.close();
  }
});

// Kills: trusting only one of the two policy sources.
test.each([
  ["registry", undefined],
  ["none", "registry"],
] satisfies [PrepareNetwork, PrepareNetwork | undefined][])(
  "prepare refuses a cold miss with class policy %s and embedder policy %s",
  async (classPolicy, configPolicy) => {
    await using f = await setup();
    const fake = new FakeDependencyPreparer();
    f.controls.dependencies = fake;
    f.controls.classPrepareNetwork = classPolicy;
    if (configPolicy !== undefined) f.controls.dataPlanePrepareNetwork = configPolicy;
    const grant = await lease(f.service, f);
    await ready(f.service, grant);
    refused(await exchange(f.service, grant, "prepare", prepareArgs), "unavailable");
    expect(fake.calls).toEqual(["readInputs"]);
  },
);

// Kills: not persisting quarantine.
test("a failed fill quarantines the authenticated tuple and is not retried", async () => {
  await using f = await setup();
  const fake = allowFetch(f);
  fake.onFill = (): Promise<typeof failedFill> => Promise.resolve(failedFill);
  const grant = await lease(f.service, f);
  await ready(f.service, grant);
  refused(await exchange(f.service, grant, "prepare", prepareArgs), "unavailable");
  expect(fake.tuples).toHaveLength(1);
  const filled = fake.tuples[0];
  expect(filled).toMatchObject({
    client: "client",
    namespace: derivePrepareNamespace("client", "check"),
  });
  expect(filled?.cacheKey).toMatch(/^[a-f0-9]{64}$/);
  expect(quarantineRows(f.path)).toEqual([
    {
      ...filled,
      untilS: f.base.state.now + 600,
      reason: "build_failed",
    },
  ]);
  refused(await exchange(f.service, grant, "prepare", prepareArgs), "unavailable");
  expect(fake.calls).toEqual(["readInputs", "suspend", "fill", "expose", "readInputs"]);
});

// Kills: quarantining lease-terminated fills.
test.each(["preempted", "released"] as const)(
  "%s during fill aborts without quarantine",
  async (state) => {
    await using f = await setup();
    const fake = allowFetch(f);
    const fill = Promise.withResolvers<typeof failedFill>();
    fake.onFill = (signal): Promise<typeof failedFill> => {
      signal.addEventListener(
        "abort",
        () => {
          fill.resolve(failedFill);
        },
        { once: true },
      );
      return fill.promise;
    };
    const grant = await lease(f.service, f);
    await ready(f.service, grant);
    const preparing = exchange(f.service, grant, "prepare", prepareArgs);
    let ending: Promise<unknown> | undefined;
    try {
      expect(await Promise.race([fake.filling.promise, preparing])).toBeInstanceOf(AbortSignal);
      if (state === "preempted") {
        ending = f.service.control.preempt(grant.leaseId);
      } else {
        ending = f.service.control.release(f.base.auth({ leaseId: grant.leaseId }));
      }
      await Promise.race([ending, Bun.sleep(250)]);
      expect((await fake.filling.promise).aborted).toBe(true);
      refused(await preparing, state === "preempted" ? "preempted" : "lease_invalid");
      expect(quarantineRows(f.path)).toEqual([]);
    } finally {
      fill.resolve(failedFill);
      await ending;
      await preparing;
    }
  },
);

// Kills: checking arguments or the Bun toolchain before rejecting unimplemented prepare.
test("prepare is unavailable before argument and toolchain checks when there is no preparer", async () => {
  await using f = await setup();
  const grant = await lease(f.service, f);
  await ready(f.service, grant);
  const reply = await exchange(f.service, grant, "prepare", prepareArgs);
  refused(reply, "unavailable");
  expect(decodeDataPlaneError(reply.stderr, reply.sshExit)).toMatchObject({
    message: "Verb not implemented",
  });
  refused(
    await exchange(f.service, grant, "prepare", { ...prepareArgs, bun: "9.9.9" }),
    "unavailable",
  );
  refused(
    await exchange(f.service, grant, "prepare", { ...prepareArgs, extra: true }),
    "unavailable",
  );
});

// Kills: advertising prepare without a preparer or suppressing it even when one is present.
test.each([false, true])(
  "hello advertises prepare iff the unit has a preparer (%s)",
  async (hasPreparer) => {
    await using f = await setup();
    if (hasPreparer) f.controls.dependencies = new FakeDependencyPreparer();
    const grant = await lease(f.service, f);
    const hello = await exchange(f.service, grant, "hello");
    expect(hello).toMatchObject({ sshExit: 0, stderr: "" });
    const { verbs } = HelloResponseSchema.parse(JSON.parse(hello.stdout.toString()));
    expect(verbs.includes("prepare")).toBe(hasPreparer);
  },
);

// Kills: a limit of its own for every lease, or one that counts leases of all clients as one.
test("the leases of a client share its part of the node's prepare slots", async () => {
  using db = temporaryDatabase();
  const f = configure(db.path);
  let slots = 0;
  const service = await createNodeService({
    ...f.deps,
    admission: {
      ...f.deps.admission,
      activeLeaseLimit: 3,
      poolTotals: { memGiB: 10, cpuQuotaPct: 100, slots: 4 },
      selectSlot: () => `slot-${String((slots += 1))}`,
    },
  });
  const held = Promise.withResolvers<undefined>();
  const reading: string[] = [];
  const grants: { client: string; grant: Awaited<ReturnType<typeof lease>> }[] = [];
  for (const client of ["client", "client", "client", "other"]) {
    const fake = allowFetch(f);
    const read = fake.readInputs.bind(fake);
    fake.readInputs = async (): ReturnType<typeof read> => {
      reading.push(client);
      await held.promise;
      return await read();
    };
    const grant = await lease(service, f, { ...acquireInput, client });
    await ready(service, grant, client);
    grants.push({ client, grant });
  }
  const preparing = grants.map(({ client, grant }) =>
    exchange(service, grant, "prepare", prepareArgs, undefined, client),
  );
  try {
    while (!reading.includes("other")) await Bun.sleep(1);
    expect(reading.toSorted()).toEqual(["client", "client", "other"]);
  } finally {
    held.resolve(undefined);
    await Promise.all(preparing);
  }
  expect((await Promise.all(preparing)).map(({ sshExit }) => sshExit)).toEqual([0, 0, 0, 0]);
  expect(reading.toSorted()).toEqual(["client", "client", "client", "other"]);
  await service.close();
});
