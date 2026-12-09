import type { RenewRequest } from "@cell/contract";

import { type ClientGrant, runClient, type RunClientDependencies } from "@cell/sdk";
import { expect, test } from "bun:test";

import { argv, execToken, grant, hello, leased } from "./client-fixtures.js";

type Sleep = { delayMs: number; wake: () => void };

function renewalFixture(
  kind: "check" | "build" = "check",
  initialTime = 0,
): {
  deps: RunClientDependencies;
  sleeps: Sleep[];
  tokens: string[];
  resume: () => void;
} {
  const pause = Promise.withResolvers<string>();
  const sleeps: Sleep[] = [];
  const tokens: string[] = [];
  let now = initialTime;
  const deps = leased(
    {
      hello: (request) => {
        tokens.push(request.execToken);
        return pause.promise;
      },
      syncPlan: (request) => {
        tokens.push(request.execToken);
        return Promise.resolve({ planId: "plan", need: [], remove: [] });
      },
      exec: (request) => {
        tokens.push(request.execToken);
        return Promise.resolve({ rc: 0, timedOut: false, stdout: "", stderr: "" });
      },
    },
    {
      nowEpochS: () => now,
      sleep: (delayMs) =>
        new Promise((resolve) => {
          sleeps.push({
            delayMs,
            wake: () => {
              now += delayMs / 1000;
              resolve();
            },
          });
        }),
    },
  );
  return {
    deps: {
      ...deps,
      control: {
        ...deps.control,
        acquire: (): Promise<ClientGrant> => Promise.resolve(grant(kind)),
      },
    },
    sleeps,
    tokens,
    resume: (): void => {
      pause.resolve(hello());
    },
  };
}

// Kills: renewing from the lease expiry instead of the signed token deadline or continuing to send the old token.
test.each([
  { kind: "check", firstDelayMs: 600_000, ttlS: 900, expiresAt: 1500 },
  { kind: "build", firstDelayMs: 300_000, ttlS: 1800, expiresAt: 1800 },
] as const)(
  "renews $kind at one third of TTL remaining and uses the rotated token",
  async (config) => {
    const { kind, firstDelayMs, ttlS, expiresAt } = config;
    const fixture = renewalFixture(kind);
    const rotated = execToken(firstDelayMs / 1000, expiresAt, kind);
    const renewals: RenewRequest[] = [];
    const result = runClient(
      argv.map((value, index) => (index === 6 && kind === "build" ? "build" : value)),
      {
        ...fixture.deps,
        control: {
          ...fixture.deps.control,
          renew: (request) => {
            renewals.push(request);
            return Promise.resolve({ ok: true, execToken: rotated, expiresAt });
          },
        },
      },
    );
    await Bun.sleep(0);
    expect(fixture.sleeps[0]?.delayMs).toBe(firstDelayMs);
    fixture.sleeps[0]?.wake();
    await Bun.sleep(0);
    expect(fixture.sleeps[1]?.delayMs).toBe(firstDelayMs);
    fixture.resume();
    expect(await result).toBe(0);
    expect(renewals).toEqual([{ leaseId: "lease", ttlS }]);
    expect(fixture.tokens).toEqual([grant(kind).execToken, rotated, rotated]);
  },
);

// Kills: permanently stopping renewal on a transient rejection, or retrying without the one-second floor.
test("retries a failed renewal no sooner than one second and rotates on success", async () => {
  const fixture = renewalFixture();
  let attempts = 0;
  const rotated = execToken(601, 1501);
  const result = runClient(argv, {
    ...fixture.deps,
    control: {
      ...fixture.deps.control,
      renew: () => {
        attempts += 1;
        if (attempts === 1) return Promise.reject(new Error("transient"));
        return Promise.resolve({ ok: true, execToken: rotated, expiresAt: 1501 });
      },
    },
  });
  await Bun.sleep(0);
  fixture.sleeps[0]?.wake();
  await Bun.sleep(0);
  expect(fixture.sleeps[1]?.delayMs).toBe(1000);
  fixture.sleeps[1]?.wake();
  await Bun.sleep(0);
  fixture.resume();
  expect(await result).toBe(0);
  expect(attempts).toBe(2);
  expect(fixture.tokens.slice(1)).toEqual([rotated, rotated]);
});

// Kills: sending a renewal after the completed lease wakes a previously scheduled sleep.
test("does not renew after a stopped sleep wakes", async () => {
  const fixture = renewalFixture();
  let attempts = 0;
  const result = runClient(argv, {
    ...fixture.deps,
    control: {
      ...fixture.deps.control,
      renew: () => {
        attempts += 1;
        return Promise.reject(new Error("unexpected renewal"));
      },
    },
  });
  fixture.resume();
  expect(await result).toBe(0);
  expect(fixture.sleeps).toHaveLength(1);
  fixture.sleeps[0]?.wake();
  await Bun.sleep(0);
  expect(attempts).toBe(0);
});

// Kills: retrying renewal without an attempt bound while the lease is still active.
test("bounds repeated failures even when the lease is still valid", async () => {
  const fixture = renewalFixture();
  let attempts = 0;
  const result = runClient(argv, {
    ...fixture.deps,
    control: {
      ...fixture.deps.control,
      renew: () => {
        attempts += 1;
        return Promise.reject(new Error("unavailable"));
      },
    },
  });
  for (let index = 0; index < 10; index += 1) {
    await Bun.sleep(0);
    fixture.sleeps[index]?.wake();
  }
  expect(attempts).toBe(8);
  expect(fixture.sleeps).toHaveLength(8);
  fixture.resume();
  expect(await result).toBe(0);
});

// Kills: retrying renew after the lease expires, even if the tracked operation has not settled.
test("does not renew when the minimum-delay wake reaches lease expiry", async () => {
  const fixture = renewalFixture("check", 899);
  let attempts = 0;
  const result = runClient(argv, {
    ...fixture.deps,
    control: {
      ...fixture.deps.control,
      renew: () => {
        attempts += 1;
        return Promise.reject(new Error("unexpected renewal"));
      },
    },
  });
  await Bun.sleep(0);
  expect(fixture.sleeps[0]?.delayMs).toBe(1000);
  fixture.sleeps[0]?.wake();
  await Bun.sleep(0);
  expect(attempts).toBe(0);
  fixture.resume();
  expect(await result).toBe(0);
});

// Kills: rescheduling at a token cap that did not advance or failing to use the refreshed token.
test("keeps a renewal token even when its deadline does not advance and stops renewing", async () => {
  const fixture = renewalFixture();
  const rotated = execToken(600, 900);
  const result = runClient(argv, {
    ...fixture.deps,
    control: {
      ...fixture.deps.control,
      renew: () => Promise.resolve({ ok: true, execToken: rotated, expiresAt: 900 }),
    },
  });
  await Bun.sleep(0);
  fixture.sleeps[0]?.wake();
  await Bun.sleep(0);
  expect(fixture.sleeps).toHaveLength(1);
  fixture.resume();
  expect(await result).toBe(0);
  expect(fixture.tokens.slice(1)).toEqual([rotated, rotated]);
});
