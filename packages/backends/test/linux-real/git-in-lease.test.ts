import { LeaseRuntime, type LeaseState, type WorkspacePublisher } from "@cell/executor";
import { afterAll, beforeAll, expect } from "bun:test";
import { createHash } from "node:crypto";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { buildRoundTrip } from "../linux/git-corpus.js";
import { FixtureRepo } from "../linux/git-fixture.js";
import { installedProfile, shippedProfile } from "../linux/seccomp-model.js";
import { createBackendFixture, image, limits, podman, root } from "./backend-fixture.js";
import { realPodmanGate } from "./preflight.js";

const imageName = "localhost/cell-linux-sandbox";

// The CI job builds the pinned sandbox image, which carries Git, into the shared store.
async function sandboxImage(): Promise<string> {
  const refs: unknown = JSON.parse(
    await podman(["image", "inspect", "--format", "{{json .RepoDigests}}", imageName + ":ci"]),
  );
  const list: readonly unknown[] = Array.isArray(refs) ? refs : [];
  const ref = list.find(
    (value: unknown) => typeof value === "string" && value.startsWith(imageName + "@sha256:"),
  );
  if (typeof ref !== "string") throw new Error("Missing local sandbox image digest");
  return ref;
}

const ready = await realPodmanGate();
const sandbox = ready ? await sandboxImage() : image;
const { backend, cleanup, leases, setup, test } = await createBackendFixture({
  imageAllowlist: [sandbox],
  gitImport: true,
});
type Backend = typeof backend;

/**
 * An import container is gone when its run returns, so nothing could be read of it afterwards.
 * This Podman drops `--rm` from an import's run and changes no other argument of any command,
 * which leaves the exited container for the test to inspect and remove.
 */
const KEEP_IMPORTS = [
  "#!/bin/sh",
  'case " $* " in *" run --rm --interactive --name cell-git-import-"*)',
  '  for arg do shift; [ "$arg" = --rm ] || set -- "$@" "$arg"; done ;;',
  "esac",
  'exec /usr/bin/podman "$@"',
  "",
].join("\n");

const shimRoot = ready ? await mkdtemp(join(tmpdir(), "cell-git-in-podman-")) : "";
const keepingPodman = ready ? join(shimRoot, "podman") : "/usr/bin/podman";
if (ready) {
  await writeFile(keepingPodman, KEEP_IMPORTS);
  await chmod(keepingPodman, 0o755);
}
// Both fixtures share the suite's state root and are used one after the other: each test ends
// its lease before the next one starts.
const profiled = await createBackendFixture({
  imageAllowlist: [sandbox],
  gitImport: true,
  seccompProfiles: true,
  ociRuntime: "crun",
  podmanPath: keepingPodman,
});

beforeAll(async () => {
  await setup();
  await profiled.setup();
}, 120_000);
afterAll(async () => {
  await cleanup();
  await profiled.cleanup();
  if (ready) await rm(shimRoot, { recursive: true, force: true });
}, 120_000);

const leaseLimits = { ...limits, timeoutS: 60, outputMaxBytes: 4096 };

function terminalRuntime(
  leaseId: string,
  workspaceRoot: string,
  leaseBackend: Backend = backend,
): LeaseRuntime {
  return new LeaseRuntime({
    backend: leaseBackend,
    leaseId,
    workspaceRoot,
    workspace: { origin: "fresh" },
    kind: "terminal",
    image: sandbox,
    limits: leaseLimits,
    now: Date.now,
    nextId: (): string => "git-in-" + crypto.randomUUID(),
    leaseState: (): LeaseState => ({ state: "active", expiresAt: Number.MAX_SAFE_INTEGER }),
    publish: (_manifest, _lease, leaseState, signal): ReturnType<WorkspacePublisher> =>
      Promise.resolve({ commit: () => !signal.aborted && leaseState().state === "active" }),
    allowedEnv: new Set(),
    isCredentialValue: (): boolean => false,
  });
}

async function read(runtime: LeaseRuntime, script: string): Promise<string> {
  const stdout: Uint8Array<ArrayBuffer>[] = [];
  const result = await runtime.exec({
    args: {
      execId: "read-" + crypto.randomUUID(),
      argv: ["/bin/sh", "-c", script],
      cwd: ".",
      env: {},
      stdin: null,
      timeoutS: leaseLimits.timeoutS,
      outputMaxBytes: leaseLimits.outputMaxBytes,
    },
    stdout: (bytes) => {
      stdout.push(Uint8Array.from(bytes));
    },
    stderr: () => undefined,
  });
  expect(result).toMatchObject({ ok: true, result: { rc: 0, timedOut: false } });
  return await new Blob(stdout).text();
}

// Kills: a git-in import that never reaches the real lease workspace, loses content, the
// executable bit or a link target on the way, or reports a refused bundle as imported.
test("a terminal lease imports a Git bundle into its real workspace and reads it back", async () => {
  const leaseId = "git-in-terminal";
  leases.add(leaseId);
  const workspaceRoot = await backend.createWorkspace(leaseId);
  const scratch = await mkdtemp(join(tmpdir(), "cell-git-in-repo-"));
  const runtime = terminalRuntime(leaseId, workspaceRoot);
  try {
    const trip = await buildRoundTrip(await FixtureRepo.create(scratch, "sha1"));
    expect(await runtime.start()).toMatchObject({ ok: true });
    expect(runtime.canGitIn()).toBe(true);
    expect(await runtime.gitIn({ head: "b".repeat(40), body: trip.body })).toEqual({
      ok: false,
      error: { code: "reject", sshExit: 65, message: "Git bundle refused: bundle-ref" },
    });
    expect(runtime.isReady()).toBe(false);
    expect(await runtime.gitIn({ head: trip.head, body: trip.body })).toEqual({
      ok: true,
      reply: { head: trip.head },
    });
    expect(runtime.isReady()).toBe(true);
    const binary = createHash("sha256")
      .update(Uint8Array.from({ length: 256 }, (_, index) => index))
      .digest("hex");
    expect(
      await read(
        runtime,
        "cat README.md run.sh && readlink lib src/up && stat -c '%a %n' run.sh README.md && " +
          "sha256sum src/binary.bin && wc -c src/empty",
      ),
    ).toBe(
      [
        "# fixture",
        "#!/bin/sh",
        "echo ok",
        "src",
        "../README.md",
        "755 run.sh",
        "644 README.md",
        `${binary}  src/binary.bin`,
        "0 src/empty",
        "",
      ].join("\n"),
    );
  } finally {
    await runtime.terminate("released");
    await rm(scratch, { recursive: true, force: true });
  }
  expect(runtime.isRetired()).toBe(false);
}, 180_000);

/** The import containers the keeping Podman left behind, by name. */
async function keptImports(): Promise<string[]> {
  const names = await podman([
    "ps",
    "--all",
    "--filter",
    "name=^cell-git-import-",
    "--format",
    "{{.Names}}",
  ]);
  return names.split("\n").filter((name) => name !== "");
}

// Kills: an importer whose container cannot run the real image's Git under the check-build
// profile, where index-pack's threads must fall back from clone3 to clone; or an import
// container that Podman did not create under the shipped check-build profile and the configured
// runtime, whatever the argv tests say of the fake.
test("under the shipped profiles an import container runs Git under check-build and crun", async () => {
  const leaseId = "git-in-profiled";
  profiled.leases.add(leaseId);
  const workspaceRoot = await profiled.backend.createWorkspace(leaseId);
  const scratch = await mkdtemp(join(tmpdir(), "cell-git-in-repo-"));
  const runtime = terminalRuntime(leaseId, workspaceRoot, profiled.backend);
  try {
    const trip = await buildRoundTrip(await FixtureRepo.create(scratch, "sha1"));
    expect(await runtime.start()).toMatchObject({ ok: true });
    expect(await runtime.gitIn({ head: trip.head, body: trip.body })).toEqual({
      ok: true,
      reply: { head: trip.head },
    });
    expect(await read(runtime, "cat README.md run.sh")).toBe("# fixture\n#!/bin/sh\necho ok\n");
    const kept = await keptImports();
    expect(kept).toHaveLength(1);
    const format =
      '{"securityOpt":{{json .HostConfig.SecurityOpt}},"runtime":{{json .OCIRuntime}},' +
      '"exit":{{json .State.ExitCode}}}';
    const { digest } = installedProfile(await shippedProfile("check-build"));
    expect(JSON.parse(await podman(["inspect", "--format", format, ...kept]))).toEqual({
      securityOpt: [
        "no-new-privileges",
        `seccomp=${join(root, "seccomp", `check-build-${digest}.json`)}`,
      ],
      runtime: "crun",
      exit: 0,
    });
  } finally {
    const kept = await keptImports();
    if (kept.length > 0) await podman(["rm", "--force", "--ignore", ...kept]);
    await runtime.terminate("released");
    await rm(scratch, { recursive: true, force: true });
  }
  expect(runtime.isRetired()).toBe(false);
}, 180_000);
