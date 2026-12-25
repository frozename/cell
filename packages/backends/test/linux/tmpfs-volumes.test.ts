import { expect, test } from "bun:test";

import {
  type CommandRequest,
  type CommandResult,
  createSandboxTmpfsVolumes,
  removeDependencyFetchContainer,
  removeSandboxTmpfsVolumes,
  sandboxVolumeUnit,
  sweepOrphanSandboxVolumes,
} from "#linux-backend";

import { limits, rejectionReason } from "./harness.js";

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

/** Answers a removal as missing, its absence check as absent, and anything else as a success. */
function gone(argv: readonly string[]): Partial<CommandResult> {
  if (argv[1] === "remove") return missing;
  return argv[1] === "exists" ? { code: 1 } : {};
}

const exists = {
  code: 125,
  stderr: encoder.encode(
    "Error: volume with name cell-x-tmp already exists: volume already exists",
  ),
};

// Kills: paying for stale-volume removal on every create.
test("volume creation creates both volumes without removing anything first", async () => {
  const fake = commands(() => ({}));
  expect(
    await createSandboxTmpfsVolumes(fake, "cell-x", { ...limits, inodes: 10 }),
  ).toBeUndefined();
  expect(fake.calls.map((argv) => `${String(argv[1])} ${String(argv.at(-1))}`)).toEqual([
    "create cell-x-tmp",
    "create cell-x-home",
  ]);
  expect(fake.calls[0]).toContain("o=uid=0,gid=0,mode=1777,noexec,nosuid,nodev,nr_inodes=5");
});

// Kills: carrying a stale volume's old limits into a new unit, or treating an already-removed
// volume as a failure.
test("volume creation replaces a stale volume of the same name", async () => {
  let stale = true;
  const fake = commands((argv) => {
    if (argv[1] === "create" && argv.at(-1) === "cell-x-tmp" && stale) {
      stale = false;
      return exists;
    }
    return gone(argv);
  });
  expect(await createSandboxTmpfsVolumes(fake, "cell-x", limits)).toBeUndefined();
  expect(fake.calls.map((argv) => `${String(argv[1])} ${String(argv.at(-1))}`)).toEqual([
    "create cell-x-tmp",
    "remove cell-x-tmp",
    "exists cell-x-tmp",
    "create cell-x-tmp",
    "create cell-x-home",
  ]);
});

// Kills: creating a unit whose volume could not be created or whose stale volume is still held.
test("volume creation reports the first failed command", async () => {
  const held = { code: 2, stderr: encoder.encode("volume is being used") };
  const stale = commands((argv) => (argv[1] === "remove" ? held : exists));
  expect((await createSandboxTmpfsVolumes(stale, "cell-x", limits))?.code).toBe(2);
  expect(stale.calls.filter((argv) => argv[1] === "create")).toHaveLength(1);
  const refused = commands((argv) => (argv[1] === "create" ? { code: 125 } : missing));
  expect((await createSandboxTmpfsVolumes(refused, "cell-x", limits))?.code).toBe(125);
  const timedOut = commands((argv) => (argv[1] === "create" ? { timedOut: true } : missing));
  expect((await createSandboxTmpfsVolumes(timedOut, "cell-x", limits))?.timedOut).toBe(true);
});

// Kills: paying two removals when one podman volume remove proves both volumes gone.
test("volume removal removes both volumes in one command", async () => {
  const fake = commands(() => ({}));
  expect(await removeSandboxTmpfsVolumes(fake, "cell-x")).toBeUndefined();
  expect(fake.calls).toEqual([["volume", "remove", "cell-x-tmp", "cell-x-home"]]);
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
  expect(await removeSandboxTmpfsVolumes(commands(gone), "cell-x")).toBeUndefined();
  const failed = commands((argv) =>
    argv.at(-1) === "cell-x-home" ? { code: 1, stderr: encoder.encode("permission denied") } : {},
  );
  expect((await removeSandboxTmpfsVolumes(failed, "cell-x"))?.code).toBe(1);
  const truncated = commands(() => ({ ...missing, outputLimitReached: true }));
  expect(await removeSandboxTmpfsVolumes(truncated, "cell-x")).toBeDefined();
});

/** Every absence check that proves nothing. */
const unprovenAnswers: readonly (Partial<CommandResult> | "not launched")[] = [
  { code: 0 },
  { code: 125 },
  { code: 1, timedOut: true },
  { code: 1, outputLimitReached: true },
  { code: 1, streamsClosedByBound: true },
  { code: 1, stdout: encoder.encode("unexpected") },
  { code: 1, stderr: encoder.encode("storage unavailable") },
  "not launched",
];

/** Answers like `gone`, but with `answer` to every volume absence check. */
function checked(answer: (typeof unprovenAnswers)[number]): ReturnType<typeof commands> {
  return commands((argv) => {
    if (argv[0] !== "volume" || argv[1] !== "exists") return gone(argv);
    if (answer === "not launched") throw new Error("spawn refused");
    return answer;
  });
}

// Kills: accepting a removal's stderr, or an inconclusive absence check, as proof that a volume is
// gone; and checking a volume whose own removal succeeded.
test("a volume reported missing needs proof of absence", async () => {
  const absent = commands(gone);
  expect(await removeSandboxTmpfsVolumes(absent, "cell-x")).toBeUndefined();
  expect(absent.calls).toEqual([
    ["volume", "remove", "cell-x-tmp", "cell-x-home"],
    ["volume", "remove", "cell-x-tmp"],
    ["volume", "exists", "cell-x-tmp"],
    ["volume", "remove", "cell-x-home"],
    ["volume", "exists", "cell-x-home"],
  ]);
  for (const answer of unprovenAnswers) {
    const unproven = checked(answer);
    expect(await removeSandboxTmpfsVolumes(unproven, "cell-x")).toMatchObject(missing);
    expect(unproven.calls.at(-1)).toEqual(["volume", "exists", "cell-x-tmp"]);
  }
  const partial = commands((argv) => (argv.length === 4 ? missing : {}));
  expect(await removeSandboxTmpfsVolumes(partial, "cell-x")).toBeUndefined();
  expect(partial.calls.map((argv) => argv[1])).toEqual(["remove", "remove", "remove"]);
});

// Kills: a fetch unit's cleanup that accepts a removal's stderr as proof that a volume is gone, or
// that treats a read-only check it could not run as a removal child it lost track of.
test("a fetch unit's missing volume needs proof of absence", async () => {
  const fetchUnit = "cell.fetch-x";
  expect(await removeDependencyFetchContainer(commands(gone), fetchUnit)).toMatchObject({
    state: "removed",
  });
  for (const answer of unprovenAnswers)
    expect(await removeDependencyFetchContainer(checked(answer), fetchUnit)).toMatchObject({
      state: "unproven",
    });
});

// Kills: applying the fetch-only no-fallback policy to ordinary lease and probe volume cleanup.
test("ordinary volume removal falls back after an unproven combined removal", async () => {
  const fake = commands((argv) => (argv.length === 4 ? { code: 124, timedOut: true } : {}));
  expect(await removeSandboxTmpfsVolumes(fake, "cell-x")).toBeUndefined();
  expect(fake.calls).toEqual([
    ["volume", "remove", "cell-x-tmp", "cell-x-home"],
    ["volume", "remove", "cell-x-tmp"],
    ["volume", "remove", "cell-x-home"],
  ]);
});

// Kills: orphaning the first volume when the second create fails, or removing a volume this call
// did not create.
test("a failed second volume create removes the first", async () => {
  const fake = commands((argv) =>
    argv[1] === "create" && argv.at(-1) === "cell-x-home"
      ? { code: 125, stderr: encoder.encode("create failed") }
      : {},
  );
  const failed = await createSandboxTmpfsVolumes(fake, "cell-x", limits);
  expect(failed?.code).toBe(125);
  expect(fake.calls.map((argv) => `${String(argv[1])} ${String(argv.at(-1))}`)).toEqual([
    "create cell-x-tmp",
    "create cell-x-home",
    "remove cell-x-tmp",
  ]);
});

// Kills: removing a volume that a failed create never made, which may belong to another unit.
test("a failed first volume create removes nothing", async () => {
  const fake = commands((argv) =>
    argv[1] === "remove" ? missing : { code: 125, stderr: encoder.encode("create failed") },
  );
  expect((await createSandboxTmpfsVolumes(fake, "cell-x", limits))?.code).toBe(125);
  expect(fake.calls.map((argv) => `${String(argv[1])} ${String(argv.at(-1))}`)).toEqual([
    "create cell-x-tmp",
  ]);
});

// Kills: a sweep that claims volumes outside the unit naming pattern or misreads their unit.
test.each([
  ["cell-lease-1-tmp", "cell-lease-1"],
  ["cell-lease-1-home", "cell-lease-1"],
  ["cell.fetch-lease_2-home", "cell.fetch-lease_2"],
  ["cell-probe-abc-tmp", "cell-probe-abc"],
  ["cell.probe-abc-tmp", "cell.probe-abc"],
  ["cell--tmp", undefined],
  ["cell-x-data", undefined],
  ["cell-a/b-tmp", undefined],
  ["other-x-tmp", undefined],
  ["cellx-tmp", undefined],
] as const)("the sweep reads %s as a volume of %s", (volume, unit) => {
  expect(sandboxVolumeUnit(volume)).toBe(unit);
});

// Kills: a sweep that removes foreign or claimed volumes, hides an unproven removal, or carries on
// from a failed listing.
test("the sweep removes only unclaimed sandbox volumes and reports failures", async () => {
  const fake = commands((argv) => {
    if (argv[1] === "ls")
      return {
        stdout: encoder.encode(
          "cell-gone-tmp\ncell-busy-home\ncell-mine-tmp\nforeign\ncell.fetch-old-tmp\n\n",
        ),
      };
    if (argv.at(-1) === "cell-busy-home") return { code: 125, stderr: encoder.encode("in use") };
    if (argv.at(-1) === "cell.fetch-old-tmp") return gone(argv);
    return {};
  });
  expect(await sweepOrphanSandboxVolumes(fake, (unit) => unit === "cell-mine")).toEqual({
    removed: ["cell-gone-tmp", "cell.fetch-old-tmp"],
    failed: ["cell-busy-home"],
  });
  expect(fake.calls[0]).toEqual([
    "volume",
    "ls",
    "--filter",
    "dangling=true",
    "--format",
    "{{.Name}}",
  ]);
  expect(fake.calls.slice(1).map((argv) => argv.at(-1))).toEqual([
    "cell-gone-tmp",
    "cell-busy-home",
    "cell.fetch-old-tmp",
    "cell.fetch-old-tmp",
  ]);
  const unlisted = commands(() => ({ code: 125 }));
  expect(await rejectionReason(sweepOrphanSandboxVolumes(unlisted, () => false))).toContain(
    "tmpfs volume sweep listing failed",
  );
  expect(unlisted.calls).toHaveLength(1);
});
