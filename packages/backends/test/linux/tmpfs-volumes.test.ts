import { expect, test } from "bun:test";

import {
  type CommandRequest,
  type CommandResult,
  createSandboxTmpfsVolumes,
  removeSandboxTmpfsVolumes,
} from "#linux-backend";

import { limits } from "./harness.js";

const encoder = new TextEncoder();

function result(patch: Partial<CommandResult> = {}): CommandResult {
  return {
    code: 0,
    stdout: encoder.encode(""),
    stderr: encoder.encode(""),
    timedOut: false,
    outputLimitReached: false,
    streamsClosedByBound: false,
    cpuS: 0,
    peakRssKiB: 0,
    ...patch,
  };
}

function commands(answer: (argv: readonly string[]) => Partial<CommandResult>): {
  readonly calls: (readonly string[])[];
  readonly base: (argv: readonly string[], extras?: Partial<CommandRequest>) => CommandRequest;
  readonly run: (request: CommandRequest) => Promise<CommandResult>;
} {
  const calls: (readonly string[])[] = [];
  return {
    calls,
    base: (argv, extras): CommandRequest => ({ argv, env: {}, ...extras }),
    run: (request): Promise<CommandResult> => {
      calls.push(request.argv);
      return Promise.resolve(result(answer(request.argv)));
    },
  };
}

const missing = { code: 1, stderr: encoder.encode("Error: no such volume cell-x-tmp") };

// Kills: carrying a stale volume's old limits into a new unit, or treating an already-removed
// volume as a failure.
test("volume creation replaces stale volumes before creating both", async () => {
  const fake = commands((argv) => (argv[1] === "remove" ? missing : {}));
  expect(
    await createSandboxTmpfsVolumes(fake, "cell-x", { ...limits, inodes: 10 }),
  ).toBeUndefined();
  expect(fake.calls.map((argv) => `${String(argv[1])} ${String(argv.at(-1))}`)).toEqual([
    "remove cell-x-tmp",
    "remove cell-x-home",
    "create cell-x-tmp",
    "create cell-x-home",
  ]);
  expect(fake.calls[2]).toContain("o=uid=0,gid=0,mode=1777,noexec,nosuid,nodev,nr_inodes=5");
});

// Kills: creating a unit whose volume could not be created or whose stale volume is still held.
test("volume creation reports the first failed command", async () => {
  const held = { code: 2, stderr: encoder.encode("volume is being used") };
  const stale = commands((argv) => (argv[1] === "remove" ? held : {}));
  expect((await createSandboxTmpfsVolumes(stale, "cell-x", limits))?.code).toBe(2);
  expect(stale.calls.some((argv) => argv[1] === "create")).toBe(false);
  const refused = commands((argv) => (argv[1] === "create" ? { code: 125 } : missing));
  expect((await createSandboxTmpfsVolumes(refused, "cell-x", limits))?.code).toBe(125);
  const timedOut = commands((argv) => (argv[1] === "create" ? { timedOut: true } : missing));
  expect((await createSandboxTmpfsVolumes(timedOut, "cell-x", limits))?.timedOut).toBe(true);
});

// Kills: reporting a unit removed while one of its volumes survived, or trusting a removal whose
// output was cut off.
test("volume removal proves both volumes gone", async () => {
  expect(
    await removeSandboxTmpfsVolumes(
      commands(() => ({})),
      "cell-x",
    ),
  ).toBeUndefined();
  expect(
    await removeSandboxTmpfsVolumes(
      commands(() => missing),
      "cell-x",
    ),
  ).toBeUndefined();
  const failed = commands((argv) =>
    argv.at(-1) === "cell-x-home" ? { code: 1, stderr: encoder.encode("permission denied") } : {},
  );
  expect((await removeSandboxTmpfsVolumes(failed, "cell-x"))?.code).toBe(1);
  const truncated = commands(() => ({ ...missing, outputLimitReached: true }));
  expect(await removeSandboxTmpfsVolumes(truncated, "cell-x")).toBeDefined();
});
