import type { LinuxBackendOptions } from "@cell/backends";
import type { DependencyPreparer, FillOutcome } from "@cell/executor";

import { beforeAll, expect } from "bun:test";
import { chmod, lstat, mkdir, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { getgid, getuid } from "node:process";

import { LinuxContainerBackend } from "#linux-backend";

import { inputs, registry, signal, tuple } from "../linux/dependency-fixtures.js";
import { image, limits, podman, root, workspaceRoot } from "./backend-fixture.js";
import { realPodmanGate, realPodmanTest } from "./preflight.js";

const ready = await realPodmanGate();
const test = realPodmanTest(ready);

const dependencyRoot = join(root, "dependencies");
const home = join(root, "podman", "home");
const configHome = join(root, "podman", "config");
const containersConfig = join(root, "podman", "containers.conf");

// The published tree is node_modules, pkg, pkg/locked, pkg/index.js (16 bytes) and pkg/locked/data (15 bytes).
const treeBytes = 31;
const treeInodes = 5;
// The byte caps also charge the manifest, whose size does not depend on the digests' values.
const digest = "0".repeat(64);
const cappedBytes =
  treeBytes +
  `${JSON.stringify([
    ["node_modules", "d", 0o555, 0, ""],
    ["node_modules/pkg", "d", 0o555, 0, ""],
    ["node_modules/pkg/index.js", "f", 0o444, 16, digest],
    ["node_modules/pkg/locked", "d", 0o555, 0, ""],
    ["node_modules/pkg/locked/data", "f", 0o444, 15, digest],
  ])}\n`.length;

type Caps = NonNullable<LinuxBackendOptions["dependencyCaps"]>;

function identity(): { uid: number; gid: number } {
  const uid = getuid?.();
  const gid = getgid?.();
  if (uid === undefined || gid === undefined) throw new Error("missing Linux service identity");
  return { uid, gid };
}

function backend(cacheRoot: string, dependencyCaps: Caps): LinuxContainerBackend {
  return new LinuxContainerBackend({
    root,
    workspaceRoot,
    dependencyRoot,
    dependencyCacheRoot: cacheRoot,
    dependencyCaps,
    home,
    configHome,
    containersConfig,
    imageAllowlist: [image],
    podmanPath: "/usr/bin/podman",
    envAllowlist: [],
    serviceUid: identity().uid,
    serviceGid: identity().gid,
    identityProvider: identity,
    registry,
    dependencyFetcher: async ({ staging }): Promise<{ ok: true }> => {
      const pkg = join(staging, "tree", "node_modules", "pkg");
      await mkdir(join(pkg, "locked"), { recursive: true });
      await writeFile(join(pkg, "index.js"), "dependency file\n");
      await writeFile(join(pkg, "locked", "data"), "read-only data\n");
      // A read-only directory makes the over-cap staging removable only from the user namespace.
      await chmod(join(pkg, "locked"), 0o555);
      return { ok: true };
    },
  });
}

interface Capped {
  readonly cacheRoot: string;
  readonly service: LinuxContainerBackend;
  readonly leases: Set<string>;
}

async function removeCache(cacheRoot: string): Promise<void> {
  await podman(["unshare", "/bin/rm", "-rf", "--one-file-system", "--", cacheRoot]);
}

/** Runs `body` over its own empty cache root and removes its leases and cache however it ends. */
async function withCaps(
  name: string,
  caps: Caps,
  body: (state: Capped) => Promise<void>,
): Promise<void> {
  const cacheRoot = join(root, `dependency-cache-caps-${name}`);
  await removeCache(cacheRoot);
  const state: Capped = { cacheRoot, service: backend(cacheRoot, caps), leases: new Set() };
  try {
    await body(state);
  } finally {
    for (const leaseId of state.leases) {
      await state.service.releaseUnit(leaseId);
      await state.service.removeWorkspaceTree(leaseId);
    }
    await removeCache(cacheRoot);
  }
}

async function preparer(state: Capped, leaseId: string): Promise<DependencyPreparer> {
  const workspace = await state.service.createWorkspace(leaseId);
  state.leases.add(leaseId);
  const unit = await state.service.createLease({
    leaseId,
    kind: "check",
    limits,
    workspaceRoot: workspace,
  });
  if (unit.dependencies === undefined) throw new Error("Linux lease is missing prepare");
  return unit.dependencies;
}

async function fill(state: Capped, leaseId: string, cacheKey: string): Promise<FillOutcome> {
  const dependencies = await preparer(state, leaseId);
  await dependencies.suspend();
  return await dependencies.fill({ ...tuple, cacheKey }, inputs, signal);
}

function entry(state: Capped, cacheKey: string): string {
  return join(state.cacheRoot, "entries", tuple.namespace, cacheKey);
}

async function exists(path: string): Promise<boolean> {
  return await lstat(path).then(
    () => true,
    () => false,
  );
}

beforeAll(async () => {
  if (!ready) return;
  for (const path of [workspaceRoot, dependencyRoot, home, configHome])
    await mkdir(path, { recursive: true });
  await writeFile(containersConfig, '[engine]\ncgroup_manager = "systemd"\n');
});

// Kills: a real publish that ignores the fill caps, or leaves the over-cap read-only staging tree behind.
test("a tree over the real fill caps fails with quota and publishes nothing", async () => {
  for (const [name, caps] of [
    ["fill-bytes", { fillBytes: cappedBytes - 1 }],
    ["fill-inodes", { fillInodes: treeInodes - 1 }],
  ] as const) {
    await withCaps(name, caps, async (state) => {
      const cacheKey = "4".repeat(64);
      expect(await fill(state, `caps-${name}`, cacheKey)).toEqual({
        ok: false,
        reason: "quota",
        detail: "Dependency tree exceeds the dependency cache cap",
      });
      expect(await exists(entry(state, cacheKey))).toBe(false);
      expect(await readdir(join(state.cacheRoot, "staging"))).toEqual([]);
    });
  }
}, 240_000);

// Kills: a real namespace cap that ignores trees already published, or counts the entry being replaced.
test("a second real tree over the namespace caps is refused and the first is kept", async () => {
  for (const [name, caps] of [
    ["namespace-bytes", { namespaceBytes: 2 * cappedBytes - 1 }],
    ["namespace-inodes", { namespaceInodes: 2 * treeInodes - 1 }],
  ] as const) {
    await withCaps(name, caps, async (state) => {
      const first = "5".repeat(64);
      const second = "6".repeat(64);
      expect(await fill(state, `caps-${name}-a`, first)).toMatchObject({
        ok: true,
        bytes: treeBytes,
        inodes: treeInodes,
      });
      expect(await fill(state, `caps-${name}-b`, second)).toMatchObject({
        ok: false,
        reason: "quota",
      });
      expect(await exists(entry(state, second))).toBe(false);
      expect(await exists(join(entry(state, first), "manifest.json"))).toBe(true);
      expect(await fill(state, `caps-${name}-c`, first)).toMatchObject({ ok: true });
      expect(await readdir(join(state.cacheRoot, "staging"))).toEqual([]);
    });
  }
}, 240_000);
