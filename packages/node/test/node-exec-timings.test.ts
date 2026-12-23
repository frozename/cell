import { parseRcTrailer } from "@cell/contract";
import { expect, test } from "bun:test";

import {
  createNodeService,
  type NodeService,
  type NodeServiceDependencies,
  NodeServiceError,
} from "../src/index.js";
import { NodeLogSchema } from "../src/lease-journal.js";
import { temporaryDatabase } from "./fixtures.js";
import { configure, lease, ready, run, type ServiceConfig } from "./node-service-fixture.js";

const BUCKETS = 19;

function onlyBucket(index: number): number[] {
  return Array.from({ length: BUCKETS }, (_, at) => (at === index ? 1 : 0));
}

async function timedService(
  path: string,
  overrides: Partial<NodeServiceDependencies>,
): Promise<{ service: NodeService; f: ServiceConfig; clock: { ms: number }; lines: string[] }> {
  const f = configure(path);
  const clock = { ms: 0 };
  const lines: string[] = [];
  const service = await createNodeService({
    ...f.deps,
    monotonicMs: () => clock.ms,
    onLog: (line): void => {
      lines.push(line);
    },
    ...overrides,
  });
  return { service, f, clock, lines };
}

type Grant = Awaited<ReturnType<typeof lease>>;

async function readyLease(service: NodeService, f: ServiceConfig): Promise<Grant> {
  const granted = await lease(service, f);
  await ready(service, granted);
  return granted;
}

// Runs one exec whose child runs for 100 ms on the injected clock and nothing else takes time.
async function hundredMillisecondExec(
  service: NodeService,
  f: ServiceConfig,
  clock: { ms: number },
  granted: Grant,
): Promise<Awaited<ReturnType<typeof run>>> {
  const hold = Promise.withResolvers<undefined>();
  f.controls.spawnHold = hold;
  const pending = run(service, granted);
  await f.controls.spawned.promise;
  await Bun.sleep(0);
  clock.ms += 100;
  hold.resolve(undefined);
  return await pending;
}

// Kills: dropping the executor's phases on the way through the lease runtime, timing a phase
// on a clock other than the injected one, or snapshotting requests that are not execs.
test("trailer timings reach the trailer, the log and the snapshot from one exec", async () => {
  using db = temporaryDatabase();
  const { service, f, clock, lines } = await timedService(db.path, { execTimings: "trailer" });
  try {
    const reply = await hundredMillisecondExec(service, f, clock, await readyLease(service, f));
    expect(reply.sshExit).toBe(7);
    expect(parseRcTrailer(reply.stderr)?.phases).toEqual({
      request: 0,
      admit: 0,
      spawn: 0,
      run: 0.1,
      collect: 0,
      finish: 0,
    });
    const execs = lines
      .map((line) => NodeLogSchema.parse(JSON.parse(line)))
      .filter(({ kind }) => kind === "exec");
    expect(execs).toMatchObject([
      {
        kind: "exec",
        outcome: "exit",
        wallMs: 100,
        phasesMs: { request: 0, admit: 0, spawn: 0, run: 100, collect: 0, finish: 0 },
      },
    ]);
    const exec = service.snapshot().exec;
    expect(exec?.outcomes).toEqual({ exit: 1, timeout: 0, error: 0 });
    expect(exec?.boundsMs).toHaveLength(BUCKETS - 1);
    expect(exec?.boundsMs[6]).toBe(100);
    expect(exec?.wall).toEqual({ count: 1, totalMs: 100, maxMs: 100, counts: onlyBucket(6) });
    expect(exec?.phases.run).toEqual(exec?.wall);
    expect(exec?.phases.spawn).toEqual({ count: 1, totalMs: 0, maxMs: 0, counts: onlyBucket(0) });
  } finally {
    await service.close();
  }
});

// Kills: counting a refused exec as an exit, or charging it phases it never entered.
test("the snapshot reflects every exec that reached a lease, by outcome", async () => {
  using db = temporaryDatabase();
  const { service, f, clock } = await timedService(db.path, { execTimings: "local" });
  try {
    const granted = await readyLease(service, f);
    const first = await hundredMillisecondExec(service, f, clock, granted);
    expect(first.stderr).toEndWith(" 0 0@@\n");
    // An exec leaves the workspace unready until the next sync, so a second exec is refused.
    const refused = await run(service, granted, "second");
    expect(refused.stderr).toBe("@@SANDBOX-ERR unavailable Workspace unavailable@@\n");
    const exec = service.snapshot().exec;
    expect(exec?.outcomes).toEqual({ exit: 1, timeout: 0, error: 1 });
    expect(exec?.wall.count).toBe(2);
    expect(exec?.phases.request.count).toBe(2);
    expect(exec?.phases.admit.count).toBe(2);
    expect(exec?.phases.run.count).toBe(1);
    expect(exec?.phases.finish.count).toBe(1);
  } finally {
    await service.close();
  }
});

// Kills: enabling any part of exec timings by default.
test("exec timings are off by default", async () => {
  using db = temporaryDatabase();
  const { service, f, clock, lines } = await timedService(db.path, {});
  try {
    const reply = await hundredMillisecondExec(service, f, clock, await readyLease(service, f));
    expect(reply.stderr).toMatch(/^@@SANDBOX-RC 7 [0-9.]+ 0 0@@\n$/);
    expect(service.snapshot()).not.toHaveProperty("exec");
    expect(lines.filter((line) => line.includes('"kind":"exec"'))).toEqual([]);
  } finally {
    await service.close();
  }
});

// Kills: accepting an unknown timings mode, which could enable the trailer by accident.
test("an unknown exec timings mode is a configuration error", async () => {
  using db = temporaryDatabase();
  const deps = { ...configure(db.path).deps };
  Reflect.set(deps, "execTimings", "on");
  const failure: unknown = await createNodeService(deps).catch((error: unknown) => error);
  expect(failure).toBeInstanceOf(NodeServiceError);
  expect(failure).toMatchObject({
    code: "INVALID_CONFIGURATION",
    message: "Invalid exec timings mode",
  });
});
