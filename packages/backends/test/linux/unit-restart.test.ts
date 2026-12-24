import { expect, test } from "bun:test";

import { awaitInvocationClients, startUnit, stopUnit } from "#linux-unit-restart";

import {
  type CommandRequest,
  type CommandResult,
  commandResult,
} from "./invocation-cgroup-fixture.js";

type Entry = Parameters<typeof awaitInvocationClients>[0] extends Iterable<infer T> ? T : never;

/** Management that answers every command with one result and records the requests. */
function management(result: Partial<CommandResult>): {
  readonly requests: CommandRequest[];
  readonly base: (argv: readonly string[], extras: Partial<CommandRequest>) => CommandRequest;
  readonly run: (request: CommandRequest) => Promise<CommandResult>;
} {
  const requests: CommandRequest[] = [];
  return {
    requests,
    base: (argv, extras): CommandRequest => ({ argv, env: {}, ...extras }),
    run: (request): Promise<CommandResult> => {
      requests.push(request);
      return Promise.resolve({ ...commandResult(), ...result });
    },
  };
}

async function failure(promise: Promise<unknown>): Promise<string> {
  return await promise.then(
    () => "resolved",
    (error: unknown) => (error instanceof Error ? error.message : String(error)),
  );
}

function client(exit: Promise<number>): Entry {
  return {
    generation: Symbol("generation"),
    kind: "terminal",
    wasLaunched: true,
    state: "exited",
    clientExit: exit,
  };
}

// Kills: giving the workload a stop grace period, or dropping the stop's own deadline.
test("a reap stops the unit at once within its own deadline", async () => {
  const commands = management({});
  await stopUnit(commands, "unit");
  expect(commands.requests).toEqual([
    { argv: ["stop", "--time", "0", "unit"], env: {}, timeoutMs: 2_000, outputMaxBytes: 4096 },
  ]);
});

// Kills: accepting a unit stop or start that failed or timed out, which restarts a unit whose
// workload may still be running or leaves it stopped.
test.each([
  ["stop", stopUnit, { code: 125 }, "Podman stop for lease reaping failed with exit code 125"],
  ["stop", stopUnit, { timedOut: true }, "Podman stop for lease reaping timed out"],
  ["start", startUnit, { code: 125 }, "Podman start for lease reaping failed with exit code 125"],
  ["start", startUnit, { timedOut: true }, "Podman start for lease reaping timed out"],
] as const)("a unit %s that reports %j fails the reap", async (_verb, step, result, reason) => {
  expect(await failure(step(management(result), "unit"))).toBe(reason);
});

// Kills: restarting the unit while an exec client is still running, which could reach the
// restarted unit.
test("a restart waits for every exec client and refuses one that does not exit", async () => {
  const exited = Promise.resolve(0);
  expect(await failure(awaitInvocationClients([client(exited), client(exited)]))).toBe("resolved");
  const running = client(new Promise<number>(() => undefined));
  expect(await failure(awaitInvocationClients([client(exited), running]))).toBe(
    "invocation clients did not exit after unit stop",
  );
}, 10_000);
