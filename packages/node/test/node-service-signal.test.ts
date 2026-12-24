import type { ExecSignal } from "@cell/executor";

import { HelloResponseSchema } from "@cell/contract";
import { expect, test } from "bun:test";

import { exchange, lease, ready, refused, run, setup } from "./node-service-fixture.js";

type Delivered = { execId: string; sig: ExecSignal };

function recordSignals(f: Awaited<ReturnType<typeof setup>>): Delivered[] {
  const delivered: Delivered[] = [];
  f.controls.signal = (execId, sig): Promise<boolean> => {
    delivered.push({ execId, sig });
    return Promise.resolve(true);
  };
  return delivered;
}

async function advertised(
  f: Awaited<ReturnType<typeof setup>>,
  grant: Awaited<ReturnType<typeof lease>>,
): Promise<readonly string[]> {
  const hello = await exchange(f.service, grant, "hello");
  return HelloResponseSchema.parse(JSON.parse(hello.stdout.toString())).verbs;
}

// Kills: advertising or serving signal when the backend unit has no exact delivery.
test("signal stays off when the backend unit cannot deliver exactly", async () => {
  await using f = await setup();
  f.controls.offerSignal = true;
  const grant = await lease(f.service, f);
  await ready(f.service, grant);
  expect(await advertised(f, grant)).not.toContain("signal");
  const reply = await exchange(f.service, grant, "signal", { execId: "once", sig: "SIGINT" });
  refused(reply, "unavailable");
  expect(reply.stderr).toContain("Verb not implemented");
});

// Kills: holding the workspace for signal, so a live exec blocks it, or dropping its arguments.
test("a live exec receives the requested signal while it runs", async () => {
  await using f = await setup();
  f.controls.offerSignal = true;
  const delivered = recordSignals(f);
  const grant = await lease(f.service, f);
  await ready(f.service, grant);
  expect(await advertised(f, grant)).toContain("signal");
  const hold = Promise.withResolvers<undefined>();
  f.controls.spawnHold = hold;
  const live = run(f.service, grant, "live");
  await f.controls.spawned.promise;
  try {
    const reply = await exchange(f.service, grant, "signal", { execId: "live", sig: "SIGINT" });
    expect(reply).toMatchObject({ sshExit: 0, stderr: "" });
    expect(reply.stdout.toString()).toBe('{"signalled":true}\n');
    expect(delivered).toEqual([{ execId: "live", sig: "SIGINT" }]);
  } finally {
    hold.resolve(undefined);
    await live;
  }
});

// Kills: resolving a signal target by anything other than the live exec ID, so it hits a later exec.
test("a signal for a finished exec never reaches the exec that follows it", async () => {
  await using f = await setup();
  f.controls.offerSignal = true;
  const delivered = recordSignals(f);
  const grant = await lease(f.service, f);
  await ready(f.service, grant);
  expect((await run(f.service, grant, "earlier")).sshExit).toBe(7);
  // An exec fences off readiness; the next one needs a fresh synchronization.
  await ready(f.service, grant);
  const hold = Promise.withResolvers<undefined>();
  f.controls.spawnHold = hold;
  f.controls.spawned = Promise.withResolvers<undefined>();
  const later = run(f.service, grant, "later");
  await f.controls.spawned.promise;
  try {
    const reply = await exchange(f.service, grant, "signal", { execId: "earlier", sig: "SIGKILL" });
    expect(reply).toMatchObject({ sshExit: 0, stderr: "" });
    expect(reply.stdout.toString()).toBe('{"signalled":false}\n');
    expect(delivered).toEqual([]);
    const current = await exchange(f.service, grant, "signal", { execId: "later", sig: "SIGTERM" });
    expect(current.stdout.toString()).toBe('{"signalled":true}\n');
    expect(delivered).toEqual([{ execId: "later", sig: "SIGTERM" }]);
  } finally {
    hold.resolve(undefined);
  }
  expect((await later).sshExit).toBe(7);
});
