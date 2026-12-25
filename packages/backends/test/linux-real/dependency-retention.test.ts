import type { DependencyFetcher, LinuxDependencyRetention } from "@cell/backends";
import type { DependencyPreparer, FillOutcome } from "@cell/executor";

import { beforeAll, expect, spyOn } from "bun:test";
import { chmod, lstat, mkdir, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { getgid, getuid } from "node:process";

import { LinuxContainerBackend } from "#linux-backend";
import { DependencyCache } from "#linux-dependency-cache";

import { inputs, registry, signal, tuple } from "../linux/dependency-fixtures.js";
import { image, limits, podman, root, workspaceRoot } from "./backend-fixture.js";
import { realPodmanGate, realPodmanTest } from "./preflight.js";

const ready = await realPodmanGate();
const test = realPodmanTest(ready);

const id = "linux-real-cache";
const dependencyRoot = join(root, "dependencies");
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

function backend(cacheRoot: string): LinuxContainerBackend {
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

/** One test's cache root, service and lease units, so no test sees another's residue or units. */
interface Retained {
  readonly cacheRoot: string;
  readonly service: LinuxContainerBackend;
  readonly leases: Set<string>;
}

function retention(owner: LinuxContainerBackend): LinuxDependencyRetention {
  const value = owner.dependencyRetention;
  if (value === undefined) throw new Error("Expected opt-in dependency retention");
  return value;
}

/** A second backend over the same state root stands in for the service after a restart. */
function restarted(state: Retained): LinuxDependencyRetention {
  return retention(backend(state.cacheRoot));
}

async function preparer(state: Retained, leaseId: string): Promise<DependencyPreparer> {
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

/** Removes every lease unit the test created, so no listed lease can still mount trash. */
async function releaseLeases(state: Retained): Promise<void> {
  for (const leaseId of state.leases) {
    await state.service.releaseUnit(leaseId);
    await state.service.removeWorkspaceTree(leaseId);
    state.leases.delete(leaseId);
  }
}

async function removeCache(cacheRoot: string): Promise<void> {
  await podman(["unshare", "/bin/rm", "-rf", "--one-file-system", "--", cacheRoot]);
}

/** Runs `body` over its own empty cache and removes its lease units and cache however it ends. */
async function withRetained(name: string, body: (state: Retained) => Promise<void>): Promise<void> {
  const cacheRoot = join(root, `dependency-cache-retention-${name}`);
  await removeCache(cacheRoot);
  const state: Retained = { cacheRoot, service: backend(cacheRoot), leases: new Set() };
  try {
    await body(state);
  } finally {
    fetcher = succeeding;
    await releaseLeases(state);
    await removeCache(cacheRoot);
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

type Claim = Parameters<LinuxDependencyRetention["remove"]>[0];

function claimFor(cacheKey: string, result: Extract<FillOutcome, { ok: true }>): Claim {
  if (result.publication === undefined) throw new Error("Expected a retention publication");
  return {
    ...tuple,
    cacheKey,
    ...result.publication,
    claimId: `claim-${cacheKey.slice(0, 8)}`,
    manifestSha256: result.manifestSha256,
  };
}

function entry(state: Retained, cacheKey: string): string {
  return join(state.cacheRoot, "entries", tuple.namespace, cacheKey);
}

async function exists(path: string): Promise<boolean> {
  return await lstat(path).then(
    () => true,
    () => false,
  );
}

/** The inode of each tree in trash: a move to trash keeps it, so it names the generation. */
async function trashedInodes(state: Retained): Promise<bigint[]> {
  const trash = join(state.cacheRoot, "trash");
  return await Promise.all(
    (await readdir(trash)).map(
      async (name) => (await lstat(join(trash, name), { bigint: true })).ino,
    ),
  );
}

interface InPlaceRace {
  readonly outcomes: PromiseSettledResult<"removed" | "unknown">[];
  /** Collectors that found the entry in place and ran the helper's discard on it. */
  readonly discards: number;
  /** What trash held once both discards had ended and before either collector removed from it. */
  readonly trashed: bigint[];
}

/**
 * Races two restarted collectors on one claim without timing. Each discard is held until both
 * collectors have found the entry in place, so both helpers start on an entry that is still
 * there. Each collector is held again until both discards have ended, and trash is read then,
 * before either removes from it.
 */
async function raceInPlace(state: Retained, claim: Claim): Promise<InPlaceRace> {
  const discard = Reflect.get(DependencyCache.prototype, "discard");
  const started = Promise.withResolvers<undefined>();
  const ended = Promise.withResolvers<bigint[]>();
  let discards = 0;
  let finished = 0;
  let trashed: Promise<bigint[]> | undefined;
  const readTrash = (): void => {
    trashed ??= trashedInodes(state);
    ended.resolve(trashed);
  };
  const spy = spyOn(DependencyCache.prototype, "discard").mockImplementation(async function (
    this: DependencyCache,
    ...args: Parameters<DependencyCache["discard"]>
  ): Promise<void> {
    discards += 1;
    if (discards === 2) started.resolve(undefined);
    await started.promise;
    try {
      await discard.apply(this, args);
    } finally {
      finished += 1;
      if (finished === 2) readTrash();
    }
    await ended.promise;
  });
  const collect = async (): Promise<"removed" | "unknown"> => {
    try {
      return await restarted(state).remove(claim);
    } finally {
      // A collector that ends without a discard fails the round; it must not hold the other.
      started.resolve(undefined);
      readTrash();
    }
  };
  try {
    const outcomes = await Promise.allSettled([collect(), collect()]);
    return { outcomes, discards, trashed: await ended.promise };
  } finally {
    spy.mockRestore();
  }
}

// The holds fix what each collector has seen, not which helper's rename the kernel takes first,
// so the round repeats to meet both orders.
const inPlaceRounds = 20;

beforeAll(async () => {
  if (!ready) return;
  for (const path of [workspaceRoot, dependencyRoot, home, configHome])
    await mkdir(path, { recursive: true });
  await writeFile(containersConfig, '[engine]\ncgroup_manager = "systemd"\n');
});

// Kills: failing a retry once the entry is already in trash, an unprivileged removal that leaves read-only trees, or erroring on a concurrent removal.
test("concurrent restarted collectors remove a generation already moved to trash", async () => {
  await withRetained("trash", async (state) => {
    const cacheKey = "1".repeat(64);
    const dependencies = await preparer(state, "retention-trash");
    const result = await fill(dependencies, cacheKey);
    const info = await lstat(entry(state, cacheKey), { bigint: true });
    expect(result.publication).toEqual({
      owner: id,
      generation: `linux-v1:${String(info.dev)}:${String(info.ino)}`,
    });
    const claim = claimFor(cacheKey, result);
    await dependencies.discard({ ...tuple, cacheKey });
    expect(await readdir(join(state.cacheRoot, "trash"))).toHaveLength(1);
    expect(
      await Promise.all([restarted(state).remove(claim), restarted(state).remove(claim)]),
    ).toEqual(["removed", "removed"]);
    expect(await exists(entry(state, cacheKey))).toBe(false);
    expect(await readdir(join(state.cacheRoot, "trash"))).toEqual([]);
    expect(await restarted(state).remove(claim)).toBe("removed");
  });
}, 120_000);

// Kills: failing or reporting unknown for the collector whose in-place discard lost the rename to the other's, moving a tree to trash for each discard, or leaving the generation in place or in trash once both report it removed.
test("concurrent restarted collectors discard a generation still in place exactly once", async () => {
  await withRetained("in-place", async (state) => {
    const dependencies = await preparer(state, "retention-in-place");
    for (let round = 0; round < inPlaceRounds; round += 1) {
      const cacheKey = `${"4".repeat(62)}${String(round).padStart(2, "0")}`;
      const result = await fill(dependencies, cacheKey);
      const { ino } = await lstat(entry(state, cacheKey), { bigint: true });
      expect(await raceInPlace(state, claimFor(cacheKey, result))).toEqual({
        outcomes: [
          { status: "fulfilled", value: "removed" },
          { status: "fulfilled", value: "removed" },
        ],
        discards: 2,
        trashed: [ino],
      });
      expect(await exists(entry(state, cacheKey))).toBe(false);
      expect(await readdir(join(state.cacheRoot, "trash"))).toEqual([]);
    }
  });
}, 120_000);

// Kills: a restarted sweep that keeps the staging residue of a fill its process never finished.
test("a restarted sweep reclaims the residue of a fill that never finished", async () => {
  await withRetained("staging", async (state) => {
    const fetching = Promise.withResolvers<undefined>();
    const resume = Promise.withResolvers<undefined>();
    fetcher = async ({
      staging,
    }): Promise<{ ok: false; reason: "build_failed"; detail: string }> => {
      await writeTree(staging);
      fetching.resolve(undefined);
      await resume.promise;
      return { ok: false, reason: "build_failed", detail: "synthetic failure" };
    };
    const dependencies = await preparer(state, "retention-staging");
    await dependencies.suspend();
    const pending = dependencies.fill({ ...tuple, cacheKey: "2".repeat(64) }, inputs, signal);
    try {
      await fetching.promise;
      const [residue] = await readdir(join(state.cacheRoot, "staging"));
      expect(residue).toMatch(/^[0-9a-f]{32}$/u);
      expect(await retention(state.service).sweep({ minimumAgeS: 0 })).toMatchObject({
        removed: [],
        preserved: [`staging/${String(residue)}`],
      });
      expect(await restarted(state).sweep({ minimumAgeS: 0 })).toEqual({
        candidates: [`staging/${String(residue)}`],
        removed: [`staging/${String(residue)}`],
        preserved: [],
        failed: [],
      });
      expect(await readdir(join(state.cacheRoot, "staging"))).toEqual([]);
    } finally {
      resume.resolve(undefined);
      await pending;
    }
  });
}, 120_000);

// Kills: removing a tampered generation or residue the cache did not name, a dry run that deletes, or sweeping trash while a real lease unit that may mount it is listed.
test("uncertain ownership is preserved and a dry run deletes nothing", async () => {
  await withRetained("ownership", async (state) => {
    const cacheKey = "3".repeat(64);
    const dependencies = await preparer(state, "retention-ownership");
    const result = await fill(dependencies, cacheKey);
    const claim = claimFor(cacheKey, result);
    expect(await restarted(state).remove({ ...claim, manifestSha256: "0".repeat(64) })).toBe(
      "unknown",
    );
    expect(await restarted(state).remove({ ...claim, owner: "another-owner" })).toBe("unknown");
    expect(
      await dependencies.checkEntry({ ...tuple, cacheKey }, result.manifestSha256, "full"),
    ).toBe("valid");
    // A fill suspends the lease, which removes its unit; exposing it again creates a listed unit.
    await dependencies.expose(null);
    await mkdir(join(state.cacheRoot, "trash", "operator-notes"));
    await dependencies.discard({ ...tuple, cacheKey });
    const trashed = (await readdir(join(state.cacheRoot, "trash"))).find((name) =>
      /^[0-9a-f]{32}$/u.test(name),
    );
    const owner = restarted(state);
    expect(await owner.sweep({ minimumAgeS: 0 })).toEqual({
      candidates: [],
      removed: [],
      preserved: [`trash/${String(trashed)}`, "trash/operator-notes"].sort(),
      failed: [],
    });
    await releaseLeases(state);
    expect(await owner.sweep({ minimumAgeS: 0, dryRun: true })).toEqual({
      candidates: [`trash/${String(trashed)}`],
      removed: [],
      preserved: ["trash/operator-notes"],
      failed: [],
    });
    expect((await readdir(join(state.cacheRoot, "trash"))).sort()).toEqual(
      ["operator-notes", String(trashed)].sort(),
    );
    expect(await owner.sweep({ minimumAgeS: 0 })).toMatchObject({
      removed: [`trash/${String(trashed)}`],
      preserved: ["trash/operator-notes"],
    });
    expect(await readdir(join(state.cacheRoot, "trash"))).toEqual(["operator-notes"]);
  });
}, 120_000);

// Kills: sweeping staging while a real Podman fetch unit, which may still mount it, is listed.
test("a sweep preserves staging while a fetch unit is listed", async () => {
  await withRetained("fetch-unit", async (state) => {
    const unit = "cell.fetch-retention-held";
    const residue = "d".repeat(32);
    const empty = { candidates: [], removed: [], preserved: [], failed: [] };
    // The first sweep lays out the empty cache this test owns.
    expect(await restarted(state).sweep({ minimumAgeS: 0 })).toEqual(empty);
    await podman(["create", "--name", unit, "--entrypoint", "/bin/true", image]);
    try {
      await mkdir(join(state.cacheRoot, "staging", residue), { mode: 0o700 });
      expect(await restarted(state).sweep({ minimumAgeS: 0 })).toEqual({
        ...empty,
        preserved: [`staging/${residue}`],
      });
    } finally {
      await podman(["rm", "--force", "--volumes", unit]);
    }
    expect(await restarted(state).sweep({ minimumAgeS: 0 })).toEqual({
      ...empty,
      candidates: [`staging/${residue}`],
      removed: [`staging/${residue}`],
    });
    expect(await readdir(join(state.cacheRoot, "staging"))).toEqual([]);
  });
}, 120_000);
