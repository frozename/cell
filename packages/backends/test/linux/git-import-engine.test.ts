import type { SandboxKind } from "@cell/contract";
import type { IsolationUnit } from "@cell/executor";

import { expect, spyOn, test } from "bun:test";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { fakeCalls, withSeccomp } from "./fake-calls.js";
import { buildRoundTrip, type RoundTrip } from "./git-corpus.js";
import { fakePodman, FixtureRepo } from "./git-fixture.js";
import { cleanup, harness, image, limits } from "./harness.js";
import { installedProfile, shippedProfile } from "./seccomp-model.js";

type State = Awaited<ReturnType<typeof harness>>;

const UNPROVEN = "OCI runtime runsc has not passed the backend probe";

/** The importer's environment as the backend passed it before any engine option existed. */
const GOLDEN_ENVIRONMENT = [
  "PATH=/usr/bin:/bin",
  "LC_ALL=C",
  "HOME=/nonexistent",
  "XDG_CONFIG_HOME=/nonexistent",
  "GIT_CONFIG_NOSYSTEM=1",
  "GIT_CONFIG_SYSTEM=/dev/null",
  "GIT_CONFIG_GLOBAL=/dev/null",
  "GIT_ATTR_NOSYSTEM=1",
  "GIT_NO_REPLACE_OBJECTS=1",
  "GIT_NO_LAZY_FETCH=1",
  "GIT_TERMINAL_PROMPT=0",
  "GIT_PROTOCOL_FROM_USER=0",
  "GIT_OPTIONAL_LOCKS=0",
  "GIT_CEILING_DIRECTORIES=/",
  "GIT_CONFIG_COUNT=12",
  "GIT_CONFIG_KEY_0=core.hooksPath",
  "GIT_CONFIG_VALUE_0=/dev/null",
  "GIT_CONFIG_KEY_1=core.fsmonitor",
  "GIT_CONFIG_VALUE_1=false",
  "GIT_CONFIG_KEY_2=core.protectHFS",
  "GIT_CONFIG_VALUE_2=true",
  "GIT_CONFIG_KEY_3=core.protectNTFS",
  "GIT_CONFIG_VALUE_3=true",
  "GIT_CONFIG_KEY_4=protocol.allow",
  "GIT_CONFIG_VALUE_4=never",
  "GIT_CONFIG_KEY_5=transfer.fsckObjects",
  "GIT_CONFIG_VALUE_5=true",
  "GIT_CONFIG_KEY_6=fetch.fsckObjects",
  "GIT_CONFIG_VALUE_6=true",
  "GIT_CONFIG_KEY_7=receive.fsckObjects",
  "GIT_CONFIG_VALUE_7=true",
  "GIT_CONFIG_KEY_8=safe.bareRepository",
  "GIT_CONFIG_VALUE_8=explicit",
  "GIT_CONFIG_KEY_9=gc.auto",
  "GIT_CONFIG_VALUE_9=0",
  "GIT_CONFIG_KEY_10=maintenance.auto",
  "GIT_CONFIG_VALUE_10=false",
  "GIT_CONFIG_KEY_11=credential.helper",
  "GIT_CONFIG_VALUE_11=",
];

/** The importer's script as the backend passed it before any engine option existed. */
const GOLDEN_SCRIPT = [
  "set -eu",
  "umask 077",
  'git init --quiet --bare --template= --object-format="$2" repo',
  'git --git-dir=repo index-pack --stdin --strict --check-self-contained-and-connected --max-input-size="$3" >/dev/null',
  '[ "$(git --git-dir=repo cat-file -t "$1")" = commit ]',
  'git --git-dir=repo fsck --strict --full --no-dangling --no-reflogs --no-progress "$1" >&2',
  '{ git --git-dir=repo rev-list --objects --no-object-names "$1" || : >rev-list.failed; } | git --git-dir=repo cat-file --batch',
  "[ ! -e rev-list.failed ]",
].join("\n");

/** The importer's run argv the backend produced before any engine option. */
function goldenImportRun(name: string, head: string, packBytes: number): string[] {
  return [
    "run",
    "--rm",
    "--interactive",
    "--name",
    name,
    "--network=none",
    "--pull=never",
    "--image-volume=ignore",
    "--log-driver=none",
    "--cap-drop=ALL",
    "--security-opt=no-new-privileges",
    "--read-only",
    "--read-only-tmpfs=false",
    "--userns=auto",
    "--user=1000:1000",
    "--pids-limit",
    "64",
    "--memory",
    "2g",
    "--cpus",
    "1",
    "--tmpfs",
    `/import:rw,nosuid,nodev,noexec,mode=1777,size=${String(2 * packBytes + 16 * 1024 * 1024)}`,
    "--workdir",
    "/import",
    "--entrypoint",
    "/bin/sh",
    ...GOLDEN_ENVIRONMENT.flatMap((value) => ["--env", value]),
    "--",
    image,
    "-c",
    GOLDEN_SCRIPT,
    "cell-git-import",
    head,
    "sha1",
    String(packBytes),
  ];
}

interface Routed {
  /** Every import container the backend ran, as its argv after the two storage options. */
  readonly runs: () => Promise<string[][]>;
}

/**
 * Routes the harness's `podman run`, with or without a runtime named before it, to a fake that
 * runs the import script with the host's Git. A run whose seccomp profile is not a file by then
 * fails, as Podman's does, so a profile written after the run cannot pass.
 */
async function routeImports(state: State): Promise<Routed> {
  const git = await fakePodman(state.root);
  await writeFile(
    join(state.root, "podman-hook"),
    [
      'hook_verb=$5; if [ "$5" = --runtime ]; then hook_verb=$7; fi',
      'if [ "$hook_verb" = run ]; then',
      '  for hook_arg in "$@"; do case "$hook_arg" in --security-opt=seccomp=*)',
      '    [ -s "${hook_arg#--security-opt=seccomp=}" ] || exit 125 ;;',
      "  esac; done",
      `  exec '${git.path}' "$@"`,
      "fi",
      "",
    ].join("\n"),
  );
  return {
    // The script argument holds newlines, so a call ends where a NUL meets the line end.
    runs: async (): Promise<string[][]> =>
      (await readFile(join(git.root, "calls"), "utf8"))
        .split("\0\n")
        .filter((call) => call !== "")
        .map((call) => call.split("\0").slice(4)),
  };
}

async function leaseUnit(state: State, leaseId: string, kind: SandboxKind): Promise<IsolationUnit> {
  const workspaceRoot = join(state.root, "workspaces", leaseId);
  await mkdir(workspaceRoot, { recursive: true });
  return await state.backend.createLease({ leaseId, kind, limits, workspaceRoot });
}

async function roundTrip(state: State): Promise<RoundTrip & { readonly packBytes: number }> {
  const trip = await buildRoundTrip(await FixtureRepo.create(state.root, "sha1"));
  // A bundle is its header lines, one empty line and then the pack.
  const header = Buffer.from(trip.body).indexOf("\n\n") + 2;
  return { ...trip, packBytes: trip.body.byteLength - header };
}

/** The one import container a fixture ran, and the golden argv for the name it was given. */
async function importRun(
  routed: Routed,
  trip: Awaited<ReturnType<typeof roundTrip>>,
): Promise<{ readonly run: string[]; readonly golden: string[] }> {
  const runs = await routed.runs();
  expect(runs).toHaveLength(1);
  const run = runs[0] ?? [];
  const name = run[run.indexOf("--name") + 1] ?? "";
  expect(name).toMatch(/^cell-git-import-[1-9][0-9]*-[0-9a-f]{24}$/u);
  return { run, golden: goldenImportRun(name, trip.head, trip.packBytes) };
}

// Kills: an argument added to, dropped from, changed in or reordered in the importer's run argv
// for either git-in kind when the backend is given no engine option.
test.each(["terminal", "scratch"] as const)(
  "with no engine option a %s lease's import run is byte-identical to the one before the options",
  async (kind) => {
    const state = await harness({ dependencyOptions: { gitImport: true } });
    try {
      const routed = await routeImports(state);
      const trip = await roundTrip(state);
      const unit = await leaseUnit(state, "git-golden", kind);
      expect(await unit.gitImport?.(trip.head, trip.body)).toMatchObject({ ok: true });
      const { run, golden } = await importRun(routed, trip);
      expect(JSON.stringify(run)).toBe(JSON.stringify(golden));
    } finally {
      await cleanup(state.root);
    }
  },
);

// Kills: a backend that does not hand its configured slice to the importer, so that an import runs
// outside the parent its lease units run under.
test("an import container runs under the backend's configured slice", async () => {
  const state = await harness({
    cgroupParent: "cell.slice",
    dependencyOptions: { gitImport: true },
  });
  try {
    const routed = await routeImports(state);
    const trip = await roundTrip(state);
    const unit = await leaseUnit(state, "git-slice", "terminal");
    expect(await unit.gitImport?.(trip.head, trip.body)).toMatchObject({ ok: true });
    const { run } = await importRun(routed, trip);
    expect(run.filter((_, index) => run[index - 1] === "--cgroup-parent")).toEqual(["cell.slice"]);
  } finally {
    await cleanup(state.root);
  }
});

// Kills: an import container left on the host's default profile and runtime while lease and
// fetch units are not; one under the lease kind's own terminal profile, which allows tracing; an
// option anywhere but where a lease unit's create has it; a profile the import names but does
// not put in place before Podman reads it; or a podman launch added to an import by the options.
test.each(["terminal", "scratch"] as const)(
  "a %s lease's importer runs under the runtime and the check-build profile",
  async (kind) => {
    const state = await harness({
      dependencyOptions: { gitImport: true, seccompProfiles: true, ociRuntime: "crun" },
    });
    try {
      const routed = await routeImports(state);
      const trip = await roundTrip(state);
      const { content, digest } = installedProfile(await shippedProfile("check-build"));
      const profile = join(state.root, "seccomp", `check-build-${digest}.json`);
      const unit = await leaseUnit(state, "git-engine", kind);
      // The lease's own create wrote the profiles, so only the import can put a lost one back.
      await rm(join(state.root, "seccomp"), { recursive: true, force: true });
      const before = await fakeCalls(state.argvLog);
      expect(await unit.gitImport?.(trip.head, trip.body)).toEqual({
        ok: true,
        head: trip.head,
        entries: trip.expected,
      });
      const { run, golden } = await importRun(routed, trip);
      expect(JSON.stringify(run)).toBe(
        JSON.stringify(["--runtime", "crun", ...withSeccomp(golden, profile)]),
      );
      expect(await readFile(profile, "utf8")).toBe(content);
      expect(await fakeCalls(state.argvLog)).toEqual(before);
    } finally {
      await cleanup(state.root);
    }
  },
);

// Kills: an import container run under runsc before a probe has passed with it or after a later
// probe failed: an importer that skips the dialect's gate, or asks for the probe unit's
// exemption from it; or a refused import that leaves nothing in the log naming the gate, since
// its outcome is the same bare "unavailable" as a Podman fault.
test("runsc runs no import container until the probe has passed with it", async () => {
  // A lazy lease registers without a unit, so the import container is the first the backend
  // would run: nothing but the importer's own gate stands before it. workspaceSync makes the
  // fake remove the probe workspace, so that a second probe can run.
  const state = await harness({
    workspaceSync: true,
    dependencyOptions: { gitImport: true, ociRuntime: "runsc", lazyLeaseContainer: true },
  });
  const errors = spyOn(console, "error").mockImplementation(() => undefined);
  const refused = { ok: false, reason: "unavailable" } as const;
  try {
    const routed = await routeImports(state);
    const trip = await roundTrip(state);
    const unit = await leaseUnit(state, "git-gated", "terminal");
    expect(await unit.gitImport?.(trip.head, trip.body)).toEqual(refused);
    expect(await routed.runs()).toEqual([]);
    expect(errors.mock.calls).toContainEqual([`git import container not created: ${UNPROVEN}`]);
    expect(await state.backend.probe()).toMatchObject({ available: true });
    expect(await unit.gitImport?.(trip.head, trip.body)).toMatchObject({ ok: true });
    const ran = (await routed.runs()).map((argv) => argv.slice(0, 4));
    expect(ran).toEqual([["--runtime", "runsc", "run", "--rm"]]);
    await writeFile(join(state.root, "dependency-create-fail"), "");
    expect((await state.backend.probe()).available).toBe(false);
    await rm(join(state.root, "dependency-create-fail"));
    expect(await unit.gitImport?.(trip.head, trip.body)).toEqual(refused);
    expect(await routed.runs()).toHaveLength(1);
  } finally {
    errors.mockRestore();
    await cleanup(state.root);
  }
}, 30_000);
