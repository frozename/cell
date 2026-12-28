import type { DependencyFetchRequest } from "@cell/backends";
import type { DependencyPreparer, RunPrepareContext, WorkspaceApplier } from "@cell/executor";

import { InputSlots, runPrepare, TupleLocks } from "@cell/executor";
import { afterAll, beforeAll, expect } from "bun:test";
import { lstat, mkdir, readFile, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getgid, getuid } from "node:process";

import { leaseMountsReason, LinuxContainerBackend } from "#linux-backend";

import { digest, encoder, registry, signal, store } from "../linux/dependency-fixtures.js";
import { containerExists, ensureInitialContainer } from "./initial-container.js";
import { realPodmanGate, realPodmanTest } from "./preflight.js";
import { scratchBarrier } from "./scratch-barrier.js";

const ready = await realPodmanGate();
const test = realPodmanTest(ready);

const image =
  "docker.io/library/redis@sha256:6b645a37f49b0546582468706b32e71a8b7fbb5ba4583d0f9e27a8004716b738";
const limits = { memGiB: 1, cpuPct: 100, pids: 64, timeoutS: 5, outputMaxBytes: 512 };
const root = join(tmpdir(), "cell-podman-integration");
const workspaceRoot = join(root, "workspaces");
const dependencyRoot = join(root, "dependencies");
const dependencyCacheRoot = join(root, "dependency-cache-integration");
const home = join(root, "podman", "home");
const configHome = join(root, "podman", "config");
const containersConfig = join(root, "podman", "containers.conf");
const lockfile = encoder.encode(
  '{"lockfileVersion":1,"workspaces":{"":{"name":"root"},"packages/a":{"name":"a"}},"packages":{}}',
);

function identity(): { uid: number; gid: number } {
  const uid = getuid?.();
  const gid = getgid?.();
  if (uid === undefined || gid === undefined) throw new Error("missing Linux service identity");
  return { uid, gid };
}

async function fetchFixture({ staging }: DependencyFetchRequest): Promise<{ ok: true }> {
  const tree = join(staging, "tree");
  const modules = join(tree, "node_modules");
  const member = join(tree, "packages", "a", "node_modules");
  await mkdir(join(modules, "pkg"), { recursive: true });
  await mkdir(join(modules, ".bin"));
  await mkdir(member);
  await writeFile(join(modules, "pkg/index.js"), "dependency file\n");
  await writeFile(join(modules, "pkg/tool"), "#!/bin/sh\nprintf 'dependency tool\\n'\n", {
    mode: 0o755,
  });
  await symlink("../pkg/tool", join(modules, ".bin/tool"));
  await symlink("../../../node_modules/pkg", join(member, "dep"));
  return { ok: true };
}

const scratch = scratchBarrier(root, "dependency-exposure", "/usr/bin/podman");

const backend = new LinuxContainerBackend({
  root,
  workspaceRoot,
  dependencyRoot,
  dependencyCacheRoot,
  home,
  configHome,
  containersConfig,
  imageAllowlist: [image],
  podmanPath: scratch.podmanPath,
  envAllowlist: [],
  serviceUid: identity().uid,
  serviceGid: identity().gid,
  identityProvider: identity,
  registry,
  dependencyFetcher: fetchFixture,
});

async function podman(args: readonly string[], expectedCode = 0): Promise<string> {
  const runRoot = `/run/user/${String(identity().uid)}`;
  const child = Bun.spawn({
    cmd: [
      "/usr/bin/podman",
      "--root",
      join(root, "podman/root"),
      "--runroot",
      join(runRoot, "cell-podman"),
      ...args,
    ],
    env: {
      HOME: home,
      XDG_CONFIG_HOME: configHome,
      CONTAINERS_CONF: containersConfig,
      PATH: "/usr/bin:/bin",
      XDG_RUNTIME_DIR: runRoot,
      DBUS_SESSION_BUS_ADDRESS: `unix:path=${runRoot}/bus`,
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [out, err, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  if (code !== expectedCode) throw new Error(`Unexpected Podman exit ${String(code)}: ${err}`);
  return out;
}

const leases = new Set<string>();

beforeAll(async () => {
  if (!ready) return;
  for (const path of [workspaceRoot, dependencyRoot, home, configHome])
    await mkdir(path, { recursive: true });
  await writeFile(containersConfig, '[engine]\ncgroup_manager = "systemd"\n');
  await scratch.install();
});

afterAll(async () => {
  if (!ready) return;
  for (const leaseId of leases) {
    await backend.releaseUnit(leaseId);
    await backend.removeWorkspaceTree(leaseId);
  }
  await podman(["unshare", "/bin/rm", "-rf", "--one-file-system", "--", dependencyCacheRoot]);
}, 120_000);

interface PrepareLease {
  readonly context: RunPrepareContext;
  readonly workspace: string;
  readonly dependencies: DependencyPreparer;
  readonly applyBatch: NonNullable<WorkspaceApplier["applyBatch"]>;
}

async function start(leaseId: string, namespaceDigit: string): Promise<PrepareLease> {
  const workspace = await backend.createWorkspace(leaseId);
  leases.add(leaseId);
  await mkdir(join(workspace, "node_modules"));
  await mkdir(join(workspace, "packages/a"), { recursive: true });
  await writeFile(join(workspace, "bun.lock"), lockfile);
  await writeFile(join(workspace, "package.json"), '{"name":"root","workspaces":["packages/*"]}');
  await writeFile(join(workspace, "packages/a/package.json"), '{"name":"a"}');
  const unit = await backend.createLease({
    leaseId,
    kind: "check",
    workspaceRoot: workspace,
    limits,
  });
  const { dependencies, workspaceApplier } = unit;
  const applyBatch = workspaceApplier?.applyBatch?.bind(workspaceApplier);
  if (dependencies === undefined || applyBatch === undefined) {
    throw new Error("Linux lease is missing prepare or sync");
  }
  const namespace = namespaceDigit.repeat(64);
  const context: RunPrepareContext = {
    preparer: dependencies,
    namespace,
    leaseId,
    store: store(),
    locks: new TupleLocks(),
    slots: new InputSlots(),
    bun: "1.4.3",
    lockfileDigest: digest(lockfile),
    client: "integration-client",
    prepareNetwork: "registry",
    kind: "check",
    signal,
    nowS: () => 0,
    leaseError: () => undefined,
    retire: (reason): void => {
      throw new Error(reason);
    },
  };
  return { context, workspace, dependencies, applyBatch };
}

async function prepare(context: RunPrepareContext): Promise<string> {
  const result = await runPrepare(context);
  expect(result).toMatchObject({ ok: true, reply: { hit: false } });
  if (!result.ok) throw new Error("prepare did not publish");
  return join(dependencyCacheRoot, "entries", context.namespace, result.reply.cacheKey);
}

async function run(
  leaseId: string,
  execId: string,
  command: string,
): ReturnType<LinuxContainerBackend["spawnIn"]> {
  return await backend.spawnIn({
    leaseId,
    execId,
    argv: ["/bin/sh", "-c", command],
    cwd: ".",
    env: {},
    stdin: null,
    limits,
    signal,
  });
}

async function inspect(leaseId: string, workspace: string, entry?: string): Promise<void> {
  const inspected = JSON.parse(await podman(["inspect", `cell-${leaseId}`])) as Parameters<
    typeof leaseMountsReason
  >[0][];
  const binds = [
    { source: workspace, destination: "/workspace", rw: true },
    {
      source: entry === undefined ? dependencyRoot : join(entry, "tree/node_modules"),
      destination: "/workspace/node_modules",
      rw: false,
    },
  ];
  if (entry !== undefined) {
    binds.push({
      source: join(entry, "tree/packages/a/node_modules"),
      destination: "/workspace/packages/a/node_modules",
      rw: false,
    });
  }
  expect(leaseMountsReason(inspected[0], binds)).toBeUndefined();
}

// Kills: writable dependency binds or a published dependency tree unreadable to uid 1000.
test("prepared root and member binds are read-only and executable in rootless Podman", async () => {
  const leaseId = "dependency-readonly";
  const { context, workspace } = await start(leaseId, "a");
  const entry = await prepare(context);
  const manifest = join(entry, "manifest.json");
  const before = digest(await readFile(manifest));
  const read = await run(
    leaseId,
    "read",
    "id -u && cat node_modules/pkg/index.js packages/a/node_modules/dep/index.js && node_modules/.bin/tool",
  );
  expect(read.code).toBe(0);
  expect(new TextDecoder().decode(read.stdout)).toBe(
    "1000\ndependency file\ndependency file\ndependency tool\n",
  );
  for (const [id, path] of [
    ["root", "node_modules"],
    ["member", "packages/a/node_modules"],
  ] as const) {
    const write = await run(leaseId, id, `touch ${path}/x`);
    expect(write.code).not.toBe(0);
    expect(new TextDecoder().decode(write.stderr)).toContain("Read-only file system");
  }
  await inspect(leaseId, workspace, entry);
  expect(digest(await readFile(manifest))).toBe(before);
  for (const [path, mode] of [
    ["", 0o555],
    ["manifest.json", 0o444],
    ["tree/node_modules/pkg/index.js", 0o444],
    ["tree/node_modules/pkg/tool", 0o555],
  ] as const) {
    const info = await lstat(join(entry, path));
    expect([info.uid, info.mode & 0o7777]).toEqual([identity().uid, mode]);
  }
}, 60_000);

// Kills: recreating a warm lease or leaving a stale member mount point that blocks workspace sync.
test("warm prepare keeps the container and detach makes member removal possible", async () => {
  const leaseId = "dependency-resync";
  const { context, workspace, dependencies, applyBatch } = await start(leaseId, "b");
  const entry = await prepare(context);
  const manifest = join(entry, "manifest.json");
  const before = digest(await readFile(manifest));
  const id = (): Promise<string> => podman(["inspect", "--format", "{{.Id}}", `cell-${leaseId}`]);
  const firstId = await id();
  expect(await runPrepare(context)).toMatchObject({ ok: true, reply: { hit: true } });
  expect(await id()).toBe(firstId);
  await dependencies.expose(null);
  expect(await id()).not.toBe(firstId);
  await inspect(leaseId, workspace);
  await podman(["unshare", "test", "-e", join(workspace, "packages/a/node_modules")], 1);
  await applyBatch(["packages/a"], [], signal, () =>
    Promise.resolve({
      admit: (): boolean => true,
      commit: (): Promise<void> => Promise.resolve(),
    }),
  );
  await podman(["unshare", "test", "-e", join(workspace, "packages/a")], 1);
  expect(digest(await readFile(manifest))).toBe(before);
}, 60_000);

// Kills: keeping lease background processes or tmpfs state across dependency exposure.
test("prepare terminates previous lease processes and resets tmpfs", async () => {
  const leaseId = "dependency-processes";
  const { context } = await start(leaseId, "c");
  const name = `cell-${leaseId}`;
  await ensureInitialContainer(backend, leaseId, containerExists(podman, name));
  // The unit's scratch check runs in the container after every start (the lease's, then the
  // recreation prepare makes). A process listing taken while it runs can lose the vanishing
  // process, so each listing waits for the wrapped Podman call of that check to return. A check
  // lease cannot join it through spawnIn: that reaps the unit and starts another check.
  await scratch.settle(name, 1);
  await podman(["exec", name, "touch", "/tmp/dependency-state"]);
  await podman(["exec", "-d", name, "sleep", "127"]);
  await podman(["exec", name, "test", "-f", "/tmp/dependency-state"]);
  expect(await podman(["top", name, "args"])).toContain("sleep 127");
  await prepare(context);
  await scratch.settle(name, 2);
  expect(await podman(["top", name, "args"])).not.toContain("sleep 127");
  expect((await run(leaseId, "check-tmp", "test ! -e /tmp/dependency-state")).code).toBe(0);
}, 60_000);
