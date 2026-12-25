import type { OciRuntime } from "@cell/backends";

import { BackendConfigError } from "@cell/backends";
import { expect, spyOn, test } from "bun:test";
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { getuid } from "node:process";

import { type CommandRequest, type CommandResult, runPodmanProcess } from "#linux-backend";

import { dependencyHarness, inputs, openLease, signal, tuple } from "./dependency-fixtures.js";
import { fakeCalls, goldenLeaseCreate, verb, withSeccomp } from "./fake-calls.js";
import { cleanup, failure, harness, image, limits, rejectionReason } from "./harness.js";
import { installedProfile, type ProfileName, shippedProfile } from "./seccomp-model.js";

type EngineOptions = NonNullable<NonNullable<Parameters<typeof harness>[0]>["dependencyOptions"]>;

const lease = { leaseId: "engine", limits, image };
const UNPROVEN = "OCI runtime runsc has not passed the backend probe";
const GATE_CLOSED =
  "OCI runtime runsc: the backend probe failed, so no unit is created under it until a probe passes";

/**
 * Sourced by the fake podman before it answers: a create whose seccomp profile is not a file by
 * then fails, as Podman's does, so a profile written after the create cannot pass.
 */
const REQUIRE_PROFILE = [
  'case " $* " in *" create "*)',
  '  for hook_arg in "$@"; do case "$hook_arg" in --security-opt=seccomp=*)',
  '    [ -s "${hook_arg#--security-opt=seccomp=}" ] || exit 125 ;;',
  "  esac; done ;;",
  "esac",
  "",
].join("\n");

async function profilePath(root: string, name: ProfileName): Promise<string> {
  const { digest } = installedProfile(await shippedProfile(name));
  return join(root, "seccomp", `${name}-${digest}.json`);
}

function golden(root: string): string[] {
  return goldenLeaseCreate({
    unit: "cell-engine",
    image,
    workspace: join(root, "workspaces", "engine"),
    dependencies: join(root, "dependencies"),
  });
}

async function creates(log: string): Promise<string[]> {
  const calls = await fakeCalls(log);
  return calls.filter((argv) => verb(argv) === "create").map((argv) => JSON.stringify(argv));
}

// Kills: a lease created without a seccomp option, under the other kind's profile, with the
// option anywhere but after no-new-privileges, or naming a file that is not the shipped profile
// by the time podman reads it.
test.each([
  ["check", "check-build"],
  ["build", "check-build"],
  ["terminal", "terminal"],
  ["scratch", "terminal"],
] as const)("a %s lease is created under the shipped %s profile", async (kind, name) => {
  const state = await harness({ dependencyOptions: { seccompProfiles: true } });
  try {
    await writeFile(join(state.root, "podman-hook"), REQUIRE_PROFILE);
    const profile = await profilePath(state.root, name);
    await state.backend.createUnit({ ...lease, kind });
    expect(await creates(state.argvLog)).toEqual([
      JSON.stringify(withSeccomp(golden(state.root), profile)),
    ]);
    expect(await readFile(profile, "utf8")).toBe(
      installedProfile(await shippedProfile(name)).content,
    );
  } finally {
    await cleanup(state.root);
  }
});

// Kills: a runtime that is not passed to create, that is passed as a create option instead of
// the engine option Podman takes before the command, or that is passed to a command which
// addresses an existing unit.
test("a configured runtime is named before create and on no other command", async () => {
  const state = await harness({ dependencyOptions: { ociRuntime: "crun" } });
  try {
    await state.backend.createUnit({ ...lease, kind: "check" });
    await state.backend.startUnit(lease.leaseId);
    await state.backend.releaseUnit(lease.leaseId);
    expect(await creates(state.argvLog)).toEqual([
      JSON.stringify(["--runtime", "crun", ...golden(state.root)]),
    ]);
    const calls = await fakeCalls(state.callLog);
    expect(calls.filter((argv) => argv.includes("--runtime")).map(verb)).toEqual(["create"]);
  } finally {
    await cleanup(state.root);
  }
});

// Kills: accepting a runtime path, which later commands could not resolve for the unit, or any
// name other than the two the backend knows how to prove.
test.each(["/usr/bin/runsc", "runc", "kata", ""])(
  "a runtime named %p is refused when the backend is built",
  async (name) => {
    const refused = await failure(
      harness({ dependencyOptions: { ociRuntime: name as OciRuntime } }),
    );
    expect(refused).toBeInstanceOf(BackendConfigError);
    expect(refused).toMatchObject({
      code: "INVALID_OPTION",
      message: "OCI runtime must be crun or runsc",
    });
  },
);

// Kills: a unit created under runsc before a probe has passed with it, a probe unit created
// without it, or a unit created after a later probe failed with it.
test("runsc creates no lease unit until the probe has passed with it", async () => {
  // workspaceSync makes the fake remove the probe workspace, so that a second probe can run.
  const state = await harness({ workspaceSync: true, dependencyOptions: { ociRuntime: "runsc" } });
  try {
    const early = state.backend.createUnit({ ...lease, leaseId: "early", kind: "check" });
    expect(await rejectionReason(early)).toContain(UNPROVEN);
    const before = await fakeCalls(state.argvLog);
    expect(before.map(verb).filter((name) => name === "create" || name === "volume")).toEqual([]);
    expect((await state.backend.probe()).available).toBe(true);
    await state.backend.createUnit({ ...lease, kind: "check" });
    const created = (await fakeCalls(state.argvLog)).filter((argv) => verb(argv) === "create");
    expect(created.map((argv) => argv.slice(0, 4))).toEqual([
      ["--runtime", "runsc", "create", "--name"],
      ["--runtime", "runsc", "create", "--name"],
    ]);
    await writeFile(join(state.root, "dependency-create-fail"), "");
    expect(await state.backend.probe()).toEqual({
      available: false,
      detail: "Podman create probe unit failed with exit code 125",
    });
    await rm(join(state.root, "dependency-create-fail"));
    const late = state.backend.createUnit({ ...lease, leaseId: "late", kind: "check" });
    expect(await rejectionReason(late)).toContain(UNPROVEN);
  } finally {
    await cleanup(state.root);
  }
});

/**
 * A backend under runsc whose every probe waits before its first podman command, `podman info`,
 * until the test lets it go: `release[n]` lets the probe that started nth run to its end. The
 * wait is a promise the test resolves, so the order probes end in is the test's alone.
 */
async function heldProbes(): Promise<{
  readonly state: Awaited<ReturnType<typeof harness>>;
  readonly release: (() => void)[];
}> {
  const release: (() => void)[] = [];
  const run = async (request: CommandRequest): Promise<CommandResult> => {
    if (request.argv[5] === "info") await new Promise<void>((go) => release.push(go));
    return await runPodmanProcess(request);
  };
  // workspaceSync makes the fake remove the probe workspace, so that a second probe can run.
  const state = await harness({
    workspaceSync: true,
    dependencyOptions: { ociRuntime: "runsc" },
    internals: { run },
  });
  return { state, release };
}

// Kills: a runsc gate set by whichever probe ends last. Of two probes that overlap, the one that
// started last holds the newer evidence, so the gate is its verdict: an earlier probe that
// passed must not open a gate the later one's failure closed, and an earlier probe that failed
// must not close a gate the later one's pass opened, or log that it did, however late it ends.
test.each([
  { earlier: "passed", later: "failed", gate: "closed" },
  { earlier: "failed", later: "passed", gate: "open" },
] as const)(
  "a probe that $earlier and ended after a later-started probe $later leaves the runsc gate $gate",
  async ({ earlier, gate }) => {
    const { state, release } = await heldProbes();
    const errors = spyOn(console, "error").mockImplementation(() => undefined);
    const failing = join(state.root, "dependency-create-fail");
    /** Lets the probe that started nth run to its end, with its unit's create failing or not. */
    const finish = async (
      probe: ReturnType<typeof state.backend.probe>,
      nth: number,
      passes: boolean,
    ): Promise<void> => {
      if (passes) await rm(failing, { force: true });
      else await writeFile(failing, "");
      release[nth]?.();
      expect((await probe).available).toBe(passes);
    };
    try {
      const first = state.backend.probe();
      const last = state.backend.probe();
      // Both have started and neither has run a command.
      expect(release).toHaveLength(2);
      await finish(last, 1, earlier === "failed");
      await finish(first, 0, earlier === "passed");
      await rm(failing, { force: true });
      const created = await rejectionReason(state.backend.createUnit({ ...lease, kind: "check" }));
      expect(created.includes(UNPROVEN) ? "closed" : created).toBe(
        gate === "closed" ? "closed" : "resolved",
      );
      expect(errors.mock.calls.filter(([message]) => message === GATE_CLOSED)).toEqual([]);
    } finally {
      errors.mockRestore();
      await cleanup(state.root);
    }
  },
);

// Kills: a first create the runsc gate refused being undone as if it had run: the refusal runs no
// command, so removing the unit and its volumes after it removes what was never created; or a
// lease that the refusal leaves unable to create its unit once a probe has passed.
test("a lazy lease the runsc gate refuses runs no podman command and stays usable", async () => {
  const uid = getuid?.() ?? 0;
  const state = await dependencyHarness({
    dependencyOptions: {
      ociRuntime: "runsc",
      lazyLeaseContainer: true,
      identityProvider: () => ({ uid, gid: 2000 }),
    },
  });
  try {
    const { unit } = await openLease(state, "held");
    const before = await fakeCalls(state.callLog);
    expect(await rejectionReason(state.backend.startUnit("held"))).toContain(UNPROVEN);
    expect(await fakeCalls(state.callLog)).toEqual(before);
    expect(await state.backend.probe()).toMatchObject({ available: true });
    await state.backend.startUnit("held");
    const created = (await fakeCalls(state.argvLog)).filter(
      (argv) => verb(argv) === "create" && argv.includes("cell-held"),
    );
    expect(created.map((argv) => argv.slice(0, 5))).toEqual([
      ["--runtime", "runsc", "create", "--name", "cell-held"],
    ]);
    await unit.cleanup();
  } finally {
    await cleanup(state.root);
  }
}, 30_000);

// Kills: a probe failure that closes the runsc gate without a word, so that units refused after
// it leave nothing in the log that says which event closed it; the same line from every failed
// probe while the gate is already closed; or the line under a runtime that has no gate.
test.each([
  ["runsc", 1],
  ["crun", 0],
] as const)("a failed probe under %s logs that the gate closed %d time(s)", async (name, times) => {
  // workspaceSync makes the fake remove the probe workspace, so that a second probe can run.
  const state = await harness({ workspaceSync: true, dependencyOptions: { ociRuntime: name } });
  const errors = spyOn(console, "error").mockImplementation(() => undefined);
  try {
    expect((await state.backend.probe()).available).toBe(true);
    expect(errors.mock.calls.filter(([message]) => message === GATE_CLOSED)).toHaveLength(0);
    await writeFile(join(state.root, "dependency-create-fail"), "");
    expect((await state.backend.probe()).available).toBe(false);
    expect((await state.backend.probe()).available).toBe(false);
    expect(errors.mock.calls.filter(([message]) => message === GATE_CLOSED)).toHaveLength(times);
  } finally {
    errors.mockRestore();
    await cleanup(state.root);
  }
});

/**
 * The podman commands one failed dependency fill runs, and its fetch unit's create argv with the
 * fixture's own directories and the fill's random names replaced, so two fixtures compare.
 */
async function fetchCreate(options: EngineOptions): Promise<{
  readonly verbs: string[];
  readonly create: string[] | undefined;
  readonly profile: string;
}> {
  const control = await mkdtemp("/tmp/cfu-");
  const state = await dependencyHarness({
    dependencyOptions: { dependencyFetchControlRoot: control, ...options },
  });
  try {
    const { dependencies } = await openLease(state);
    await writeFile(join(state.root, "dependency-create-fail"), "");
    await dependencies.suspend();
    expect(await dependencies.fill(tuple, inputs, signal)).toMatchObject({
      ok: false,
      reason: "unavailable",
    });
    const calls = await fakeCalls(state.argvLog);
    const canonical = await realpath(state.root);
    const portable = (arg: string): string =>
      arg
        .replaceAll(canonical, "<root>")
        .replaceAll(state.root, "<root>")
        .replace(/staging\/[0-9a-f]{32}\//u, "staging/<fill>/")
        .replace(/^\/tmp\/cfu-[^/]+\/[0-9a-f]{16}:/u, "<control>:");
    return {
      verbs: calls.map(verb),
      create: calls
        .find((argv) => verb(argv) === "create" && argv.includes("cell.fetch-dependency-lease"))
        ?.map(portable),
      profile: await profilePath("<root>", "check-build"),
    };
  } finally {
    await cleanup(state.root);
    await cleanup(control);
  }
}

// Kills: a dependency fetch unit left on the host's default profile and runtime while lease
// units are not, or a fill that costs a podman launch more with the options set.
test("a dependency fetch unit gets the runtime and the check-build profile", async () => {
  const plain = await fetchCreate({});
  const configured = await fetchCreate({ seccompProfiles: true, ociRuntime: "crun" });
  expect(plain.create?.slice(0, 3)).toEqual(["create", "--name", "cell.fetch-dependency-lease"]);
  expect(plain.create?.join("\n")).toContain("<control>:/cell/ctl:ro");
  expect(configured.create).toEqual([
    "--runtime",
    "crun",
    ...withSeccomp(plain.create ?? [], configured.profile),
  ]);
  expect(configured.verbs).toEqual(plain.verbs);
}, 30_000);

const FETCH_UNIT = "cell.fetch-dependency-lease";

/** The creates of the fetch unit and of its two tmpfs volumes in a log, in the order they ran. */
async function fetchCreates(log: string): Promise<string[]> {
  const calls = await fakeCalls(log);
  return calls.flatMap((argv) => {
    if (verb(argv) === "create" && argv.includes(FETCH_UNIT)) return [argv.slice(0, 5).join(" ")];
    const volume = argv.at(-1) ?? "";
    return verb(argv) === "volume" && argv[1] === "create" && volume.startsWith(FETCH_UNIT)
      ? [`volume create ${volume}`]
      : [];
  });
}

// Kills: a fetch unit, or its tmpfs volumes, created under runsc before a probe has passed with
// it or after a later probe failed: a fill that skips the fetch side's own prepare, or a fetch
// engine that asks for the probe unit's exemption from the gate.
test("runsc creates no fetch unit until the probe has passed with it", async () => {
  const uid = getuid?.() ?? 0;
  const control = await mkdtemp("/tmp/cfu-");
  // A lazy lease registers without a unit, so the fill's fetch unit is the first unit the
  // backend would create: nothing but the fetch side's own gate stands before it. The identity
  // is the fixture's service account, which the probe requires and the control root is owned by.
  const state = await dependencyHarness({
    dependencyOptions: {
      dependencyFetchControlRoot: control,
      ociRuntime: "runsc",
      lazyLeaseContainer: true,
      identityProvider: () => ({ uid, gid: 2000 }),
    },
  });
  const refused = { ok: false, reason: "unavailable" };
  const underRunsc = [
    `volume create ${FETCH_UNIT}-tmp`,
    `volume create ${FETCH_UNIT}-home`,
    `--runtime runsc create --name ${FETCH_UNIT}`,
  ];
  try {
    const { dependencies } = await openLease(state);
    await dependencies.suspend();
    expect(await dependencies.fill(tuple, inputs, signal)).toMatchObject(refused);
    expect(await fetchCreates(state.argvLog)).toEqual([]);
    expect(await state.backend.probe()).toMatchObject({ available: true });
    // The fake fails the create it was asked for, so the fill stops there with the create logged.
    await writeFile(join(state.root, "dependency-create-fail"), "");
    expect(await dependencies.fill(tuple, inputs, signal)).toMatchObject(refused);
    expect(await fetchCreates(state.argvLog)).toEqual(underRunsc);
    expect(await state.backend.probe()).toEqual({
      available: false,
      detail: "Podman create probe unit failed with exit code 125",
    });
    await rm(join(state.root, "dependency-create-fail"));
    expect(await dependencies.fill(tuple, inputs, signal)).toMatchObject(refused);
    expect(await fetchCreates(state.argvLog)).toEqual(underRunsc);
  } finally {
    await cleanup(state.root);
    await cleanup(control);
  }
}, 30_000);

// Kills: a fill the runsc gate refused that leaves no trace: its outcome is the same bare
// "unavailable" as a registry fault, so the log line is all that names the gate.
test("a fill the runsc gate refuses logs the refusal", async () => {
  const uid = getuid?.() ?? 0;
  const control = await mkdtemp("/tmp/cfu-");
  const state = await dependencyHarness({
    dependencyOptions: {
      dependencyFetchControlRoot: control,
      ociRuntime: "runsc",
      lazyLeaseContainer: true,
      identityProvider: () => ({ uid, gid: 2000 }),
    },
  });
  const errors = spyOn(console, "error").mockImplementation(() => undefined);
  try {
    const { dependencies } = await openLease(state);
    await dependencies.suspend();
    expect(await dependencies.fill(tuple, inputs, signal)).toMatchObject({
      ok: false,
      reason: "unavailable",
    });
    expect(errors.mock.calls).toContainEqual([`dependency fetch unit not created: ${UNPROVEN}`]);
  } finally {
    errors.mockRestore();
    await cleanup(state.root);
    await cleanup(control);
  }
}, 30_000);

// Kills: a fetch unit created while its seccomp profile file is missing: no lease create runs
// between the loss and the fill, so the fill must put the shipped profile back itself, before
// Podman reads it.
test("a fill puts a lost profile back before it creates the fetch unit", async () => {
  const control = await mkdtemp("/tmp/cfu-");
  const state = await dependencyHarness({
    dependencyOptions: { dependencyFetchControlRoot: control, seccompProfiles: true },
  });
  try {
    await writeFile(join(state.root, "podman-hook"), REQUIRE_PROFILE);
    const { dependencies } = await openLease(state);
    const profile = await profilePath(state.root, "check-build");
    // Fails unless the lease's own create wrote the profile, so the loss below is a real one.
    await rm(profile);
    await dependencies.suspend();
    // The fake's fetch unit builds nothing, so the fill is unavailable either way. The hook fails
    // a create before the fake logs it, so a logged create is one that read its profile.
    await dependencies.fill(tuple, inputs, signal);
    const created = (await fakeCalls(state.argvLog)).filter(
      (argv) => verb(argv) === "create" && argv.includes(FETCH_UNIT),
    );
    expect(created.map((argv) => argv.filter((arg) => arg.includes("seccomp=")))).toEqual([
      [`--security-opt=seccomp=${profile}`],
    ]);
    expect(await readFile(profile, "utf8")).toBe(
      installedProfile(await shippedProfile("check-build")).content,
    );
  } finally {
    await cleanup(state.root);
    await cleanup(control);
  }
}, 30_000);

/** The podman commands a lease runs from create to release, without the background scratch checks. */
const LEASE_VERBS = [
  ...["volume", "volume", "create"], // createUnit: the two scratch volumes, then the unit
  "start", // startUnit
  ...["exec", "stop", "start"], // execUnit, and the whole-unit restart an exec ends with in this fixture
  ...["stop", "start"], // reap
  ...["rm", "volume"], // releaseUnit
];

async function leaseVerbs(options: EngineOptions): Promise<string[]> {
  const state = await harness({ dependencyOptions: options });
  try {
    await state.backend.createUnit({ ...lease, kind: "check" });
    await state.backend.startUnit(lease.leaseId);
    const ran = await state.backend.execUnit({
      leaseId: lease.leaseId,
      execId: "tool",
      argv: ["tool"],
      cwd: ".",
      env: {},
      stdin: null,
      limits,
      signal: new AbortController().signal,
    });
    expect(ran.code).toBe(0);
    await state.backend.reap(lease.leaseId);
    await state.backend.releaseUnit(lease.leaseId);
    return (await fakeCalls(state.argvLog)).map(verb);
  } finally {
    await cleanup(state.root);
  }
}

// Kills: a podman launch added to create, start, exec, reap or release by the seccomp profile
// or the runtime: both must be arguments of the one create, never a command of their own.
test("the engine options add no podman launch to a lease", async () => {
  expect(await leaseVerbs({})).toEqual(LEASE_VERBS);
  expect(await leaseVerbs({ seccompProfiles: true, ociRuntime: "crun" })).toEqual(LEASE_VERBS);
}, 30_000);
