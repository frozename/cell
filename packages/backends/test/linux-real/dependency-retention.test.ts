import type { DependencyFetcher, LinuxDependencyRetention } from "@cell/backends";
import type { DependencyPreparer, FillOutcome } from "@cell/executor";

import { afterAll, beforeAll, expect } from "bun:test";
import { chmod, lstat, mkdir, readdir, rmdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { getgid, getuid } from "node:process";

import { LinuxContainerBackend } from "#linux-backend";

import { inputs, registry, signal, tuple } from "../linux/dependency-fixtures.js";
import { image, limits, podman, root, workspaceRoot } from "./backend-fixture.js";
import { realPodmanGate, realPodmanTest } from "./preflight.js";

const ready = await realPodmanGate();
const test = realPodmanTest(ready);

const id = "linux-real-cache";
const dependencyRoot = join(root, "dependencies");
const cacheRoot = join(root, "dependency-cache-retention");
const home = join(root, "podman", "home");
const configHome = join(root, "podman", "config");
const containersConfig = join(root, "podman", "containers.conf");

function identity(): { uid: number; gid: number } {
  const uid = getuid?.();
  const gid = getgid?.();
  if (uid === undefined || gid === undefined) throw new Error("missing Linux service identity");
  return { uid, gid };
}

async function writeTree(staging: string): Promise<void> {
  const pkg = join(staging, "tree", "node_modules", "pkg");
  await mkdir(join(pkg, "locked"), { recursive: true });
  await writeFile(join(pkg, "index.js"), "dependency file\n");
  await writeFile(join(pkg, "locked", "data"), "read-only data\n");
  // An unprivileged unlink cannot empty a read-only directory; removal needs the user namespace.
  await chmod(join(pkg, "locked"), 0o555);
}

const succeeding: DependencyFetcher = async ({ staging }) => {
  await writeTree(staging);
  return { ok: true };
};
let fetcher = succeeding;

function backend(): LinuxContainerBackend {
  return new LinuxContainerBackend({
    root,
    workspaceRoot,
    dependencyRoot,
    dependencyCacheRoot: cacheRoot,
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
    dependencyFetcher: (request) => fetcher(request),
    dependencyRetention: { id },
  });
}

const service = backend();
const leases = new Set<string>();

function retention(owner: LinuxContainerBackend): LinuxDependencyRetention {
  const value = owner.dependencyRetention;
  if (value === undefined) throw new Error("Expected opt-in dependency retention");
  return value;
}

/** A second backend over the same state root stands in for the service after a restart. */
function restarted(): LinuxDependencyRetention {
  return retention(backend());
}

async function preparer(leaseId: string): Promise<DependencyPreparer> {
  const workspace = await service.createWorkspace(leaseId);
  leases.add(leaseId);
  const unit = await service.createLease({
    leaseId,
    kind: "check",
    limits,
    workspaceRoot: workspace,
  });
  if (unit.dependencies === undefined) throw new Error("Linux lease is missing prepare");
  return unit.dependencies;
}

/** Removes every lease unit this file created, so no listed lease can still mount trash. */
async function releaseLeases(): Promise<void> {
  for (const leaseId of leases) {
    await service.releaseUnit(leaseId);
    await service.removeWorkspaceTree(leaseId);
    leases.delete(leaseId);
  }
}

async function fill(
  dependencies: DependencyPreparer,
  cacheKey: string,
): Promise<Extract<FillOutcome, { ok: true }>> {
  await dependencies.suspend();
  const result = await dependencies.fill({ ...tuple, cacheKey }, inputs, signal);
  if (!result.ok) throw new Error(result.detail);
  return result;
}

function claimFor(
  cacheKey: string,
  result: Extract<FillOutcome, { ok: true }>,
): Parameters<LinuxDependencyRetention["remove"]>[0] {
  if (result.publication === undefined) throw new Error("Expected a retention publication");
  return {
    ...tuple,
    cacheKey,
    ...result.publication,
    claimId: `claim-${cacheKey.slice(0, 8)}`,
    manifestSha256: result.manifestSha256,
  };
}

function entry(cacheKey: string): string {
  return join(cacheRoot, "entries", tuple.namespace, cacheKey);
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

afterAll(async () => {
  if (!ready) return;
  await releaseLeases();
  await podman(["unshare", "/bin/rm", "-rf", "--one-file-system", "--", cacheRoot]);
}, 120_000);

// Kills: failing a retry once the entry is already in trash, an unprivileged removal that leaves read-only trees, or erroring on a concurrent removal.
test("concurrent restarted collectors remove a generation already moved to trash", async () => {
  const cacheKey = "1".repeat(64);
  const dependencies = await preparer("retention-trash");
  const result = await fill(dependencies, cacheKey);
  const info = await lstat(entry(cacheKey), { bigint: true });
  expect(result.publication).toEqual({
    owner: id,
    generation: `linux-v1:${String(info.dev)}:${String(info.ino)}`,
  });
  const claim = claimFor(cacheKey, result);
  await dependencies.discard({ ...tuple, cacheKey });
  expect(await readdir(join(cacheRoot, "trash"))).toHaveLength(1);
  expect(await Promise.all([restarted().remove(claim), restarted().remove(claim)])).toEqual([
    "removed",
    "removed",
  ]);
  expect(await exists(entry(cacheKey))).toBe(false);
  expect(await readdir(join(cacheRoot, "trash"))).toEqual([]);
  expect(await restarted().remove(claim)).toBe("removed");
}, 120_000);

// Kills: a restarted sweep that keeps the staging residue of a fill its process never finished.
test("a restarted sweep reclaims the residue of a fill that never finished", async () => {
  const fetching = Promise.withResolvers<undefined>();
  const resume = Promise.withResolvers<undefined>();
  fetcher = async ({ staging }): Promise<{ ok: false; reason: "build_failed"; detail: string }> => {
    await writeTree(staging);
    fetching.resolve(undefined);
    await resume.promise;
    return { ok: false, reason: "build_failed", detail: "synthetic failure" };
  };
  const dependencies = await preparer("retention-staging");
  await dependencies.suspend();
  const pending = dependencies.fill({ ...tuple, cacheKey: "2".repeat(64) }, inputs, signal);
  try {
    await fetching.promise;
    const [residue] = await readdir(join(cacheRoot, "staging"));
    expect(residue).toMatch(/^[0-9a-f]{32}$/u);
    expect(await retention(service).sweep({ minimumAgeS: 0 })).toMatchObject({
      removed: [],
      preserved: [`staging/${String(residue)}`],
    });
    expect(await restarted().sweep({ minimumAgeS: 0 })).toEqual({
      candidates: [`staging/${String(residue)}`],
      removed: [`staging/${String(residue)}`],
      preserved: [],
      failed: [],
    });
    expect(await readdir(join(cacheRoot, "staging"))).toEqual([]);
  } finally {
    resume.resolve(undefined);
    await pending;
    fetcher = succeeding;
  }
}, 120_000);

// Kills: removing a tampered generation or residue the cache did not name, a dry run that deletes, or sweeping trash while a real lease unit that may mount it is listed.
test("uncertain ownership is preserved and a dry run deletes nothing", async () => {
  const cacheKey = "3".repeat(64);
  const dependencies = await preparer("retention-ownership");
  const result = await fill(dependencies, cacheKey);
  const claim = claimFor(cacheKey, result);
  expect(await restarted().remove({ ...claim, manifestSha256: "0".repeat(64) })).toBe("unknown");
  expect(await restarted().remove({ ...claim, owner: "another-owner" })).toBe("unknown");
  expect(await dependencies.checkEntry({ ...tuple, cacheKey }, result.manifestSha256, "full")).toBe(
    "valid",
  );
  await mkdir(join(cacheRoot, "trash", "operator-notes"));
  await dependencies.discard({ ...tuple, cacheKey });
  const trashed = (await readdir(join(cacheRoot, "trash"))).find((name) =>
    /^[0-9a-f]{32}$/u.test(name),
  );
  const owner = restarted();
  expect(await owner.sweep({ minimumAgeS: 0 })).toEqual({
    candidates: [],
    removed: [],
    preserved: [`trash/${String(trashed)}`, "trash/operator-notes"].sort(),
    failed: [],
  });
  await releaseLeases();
  expect(await owner.sweep({ minimumAgeS: 0, dryRun: true })).toEqual({
    candidates: [`trash/${String(trashed)}`],
    removed: [],
    preserved: ["trash/operator-notes"],
    failed: [],
  });
  expect((await readdir(join(cacheRoot, "trash"))).sort()).toEqual(
    ["operator-notes", String(trashed)].sort(),
  );
  expect(await owner.sweep({ minimumAgeS: 0 })).toMatchObject({
    removed: [`trash/${String(trashed)}`],
    preserved: ["trash/operator-notes"],
  });
  expect(await readdir(join(cacheRoot, "trash"))).toEqual(["operator-notes"]);
  await rmdir(join(cacheRoot, "trash", "operator-notes"));
}, 120_000);

// Kills: sweeping staging while a real Podman fetch unit, which may still mount it, is listed.
test("a sweep preserves staging while a fetch unit is listed", async () => {
  const unit = "cell.fetch-retention-held";
  const residue = "d".repeat(32);
  await podman(["create", "--name", unit, "--entrypoint", "/bin/true", image]);
  try {
    await mkdir(join(cacheRoot, "staging", residue), { mode: 0o700 });
    expect(await restarted().sweep({ minimumAgeS: 0 })).toMatchObject({
      removed: [],
      preserved: [`staging/${residue}`],
    });
  } finally {
    await podman(["rm", "--force", "--volumes", unit]);
  }
  expect(await restarted().sweep({ minimumAgeS: 0 })).toMatchObject({
    removed: [`staging/${residue}`],
    preserved: [],
  });
  expect(await readdir(join(cacheRoot, "staging"))).toEqual([]);
}, 120_000);
