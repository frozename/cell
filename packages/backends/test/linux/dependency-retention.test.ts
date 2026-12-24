import type { DependencyFetcher, LinuxDependencyRetention } from "@cell/backends";
import type { FillOutcome } from "@cell/executor";

import { expect, spyOn, test } from "bun:test";
import { chmod, lstat, mkdir, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { LinuxContainerBackend } from "#linux-backend";
import { DependencyCache } from "#linux-dependency-cache";

import {
  dependencyHarness,
  entry,
  type Fixture,
  fixtureOptions,
  inputs,
  openLease,
  relax,
  signal,
  tuple,
  writeModules,
} from "./dependency-fixtures.js";
import { cleanup, rejectionReason } from "./harness.js";

const id = "linux-cache";

const built: DependencyFetcher = async ({ staging }) => {
  await writeModules(staging);
  return { ok: true };
};

function cache(root: string, ...parts: string[]): string {
  return join(root, "dependency-cache", ...parts);
}

function retention(backend: LinuxContainerBackend): LinuxDependencyRetention {
  const owner = backend.dependencyRetention;
  if (owner === undefined) throw new Error("Expected opt-in dependency retention");
  return owner;
}

/** A second backend over the same state root stands in for the service after a restart. */
function restarted(root: string): LinuxDependencyRetention {
  return retention(
    new LinuxContainerBackend({ ...fixtureOptions(root), dependencyRetention: { id } }),
  );
}

async function retained(fetcher: DependencyFetcher = built): Promise<{
  state: Fixture;
  fill: (key?: string) => Promise<Extract<FillOutcome, { ok: true }>>;
}> {
  const state = await dependencyHarness({
    dependencyOptions: { dependencyFetcher: fetcher, dependencyRetention: { id } },
  });
  const { dependencies } = await openLease(state);
  return {
    state,
    fill: async (cacheKey = tuple.cacheKey): Promise<Extract<FillOutcome, { ok: true }>> => {
      await dependencies.suspend();
      const result = await dependencies.fill({ ...tuple, cacheKey }, inputs, signal);
      if (!result.ok) throw new Error(result.detail);
      return result;
    },
  };
}

function claimFor(
  result: Extract<FillOutcome, { ok: true }>,
  claimId = "claim-1",
): Parameters<LinuxDependencyRetention["remove"]>[0] {
  if (result.publication === undefined) throw new Error("Expected a retention publication");
  return { ...tuple, ...result.publication, claimId, manifestSha256: result.manifestSha256 };
}

async function exists(path: string): Promise<boolean> {
  return await lstat(path).then(
    () => true,
    () => false,
  );
}

async function release(state: Fixture): Promise<void> {
  await relax(cache(state.root));
  await cleanup(state.root);
}

// Kills: reporting a publication without the opt-in, or naming a generation the entry inode does not carry.
test("only an opted-in backend names the published generation by its entry inode", async () => {
  const plain = await dependencyHarness({ dependencyOptions: { dependencyFetcher: built } });
  try {
    const { dependencies } = await openLease(plain);
    await dependencies.suspend();
    const result = await dependencies.fill(tuple, inputs, signal);
    expect(result).toMatchObject({ ok: true });
    expect(result.ok && result.publication).toBeUndefined();
    expect(plain.backend.dependencyRetention).toBeUndefined();
  } finally {
    await release(plain);
  }
  const { state, fill } = await retained();
  try {
    const result = await fill();
    const info = await lstat(entry(state.root), { bigint: true });
    expect(result.publication).toEqual({
      owner: id,
      generation: `linux-v1:${String(info.dev)}:${String(info.ino)}`,
    });
  } finally {
    await release(state);
  }
});

// Kills: turning a fill whose entry is already published into a failure when naming its generation errors.
test.each(["EACCES", "ELOOP", "EIO"])(
  "a published fill stays successful and unretained when naming its generation fails with %s",
  async (code) => {
    const { state, fill } = await retained();
    const named = spyOn(DependencyCache.prototype, "generation").mockRejectedValueOnce(
      Object.assign(new Error("generation unavailable"), { code }),
    );
    try {
      const result = await fill();
      expect(named).toHaveBeenCalledTimes(1);
      expect(result.publication).toBeUndefined();
      expect(await exists(join(entry(state.root), "manifest.json"))).toBe(true);
    } finally {
      named.mockRestore();
      await release(state);
    }
  },
);

// Kills: failing a retry once the entry is already in trash, leaving the trashed tree behind, or erroring on a concurrent removal.
test.each(["in place", "already moved to trash"] as const)(
  "concurrent collectors after a restart remove a generation %s exactly once",
  async (stage) => {
    const { state, fill } = await retained();
    try {
      const claim = claimFor(await fill());
      if (stage === "already moved to trash") {
        const { dependencies } = await openLease(state, "interrupted-collector");
        await dependencies.discard(tuple);
        expect(await readdir(cache(state.root, "trash"))).toHaveLength(1);
      }
      const outcomes = await Promise.all([
        restarted(state.root).remove(claim),
        restarted(state.root).remove(claim),
      ]);
      expect(outcomes).toEqual(["removed", "removed"]);
      expect(await exists(entry(state.root))).toBe(false);
      expect(await readdir(cache(state.root, "trash"))).toEqual([]);
      expect(await restarted(state.root).remove(claim)).toBe("removed");
    } finally {
      await release(state);
    }
  },
);

// Kills: keeping failed-fill staging residue after a restart, or sweeping the staging tree of a fill still running.
test("a restarted sweep reclaims failed-fill staging and spares a running fill", async () => {
  const running = Promise.withResolvers<undefined>();
  const resume = Promise.withResolvers<undefined>();
  let calls = 0;
  const { state, fill } = await retained(async ({ staging }) => {
    calls += 1;
    await writeModules(staging);
    if (calls === 1) return { ok: false, reason: "build_failed", detail: "synthetic failure" };
    running.resolve(undefined);
    await resume.promise;
    return { ok: true };
  });
  try {
    await writeFile(join(state.root, "staging-rm-fail"), "");
    expect(await rejectionReason(fill())).toContain("synthetic failure");
    await rm(join(state.root, "staging-rm-fail"));
    const [residue] = await readdir(cache(state.root, "staging"));
    if (residue === undefined) throw new Error("Expected failed-fill residue");
    const sweep = await restarted(state.root).sweep({ minimumAgeS: 0 });
    expect(sweep).toEqual({
      candidates: [`staging/${residue}`],
      removed: [`staging/${residue}`],
      preserved: [],
      failed: [],
    });
    expect(await readdir(cache(state.root, "staging"))).toEqual([]);
    const second = fill("c".repeat(64));
    await running.promise;
    const [live] = await readdir(cache(state.root, "staging"));
    const spared = await retention(state.backend).sweep({ minimumAgeS: 0 });
    expect(spared.preserved).toEqual([`staging/${String(live)}`]);
    expect(spared.removed).toEqual([]);
    resume.resolve(undefined);
    expect((await second).manifestSha256).toMatch(/^[0-9a-f]{64}$/u);
  } finally {
    resume.resolve(undefined);
    await release(state);
  }
});

// Kills: removing an entry for another owner, a tampered generation, a newer generation at the same address, or trash and staging residue the cache did not name.
test("anything of uncertain ownership is preserved", async () => {
  const { state, fill } = await retained();
  try {
    const first = claimFor(await fill());
    const owner = restarted(state.root);
    expect(await owner.remove({ ...first, owner: "another-owner" })).toBe("unknown");
    expect(await owner.remove({ ...first, generation: "unparsed" })).toBe("unknown");
    expect(await owner.remove({ ...first, manifestSha256: "0".repeat(64) })).toBe("unknown");
    expect(await exists(join(entry(state.root), "manifest.json"))).toBe(true);
    const { dependencies } = await openLease(state, "replacing-lease");
    await dependencies.discard(tuple);
    const second = await fill();
    expect(second.publication?.generation).not.toBe(first.generation);
    expect(await owner.remove(first)).toBe("removed");
    expect(await dependencies.checkEntry(tuple, second.manifestSha256, "full")).toBe("valid");
    const foreign = [
      ["trash", "not-a-cache-name"],
      ["trash", "f".repeat(31)],
      ["staging", "operator-notes"],
    ] as const;
    for (const [parent, name] of foreign) await mkdir(cache(state.root, parent, name));
    await writeFile(cache(state.root, "trash", "e".repeat(32)), "a file, not a cache tree");
    await dependencies.discard(tuple);
    const [young] = (await readdir(cache(state.root, "trash")))
      .filter((name) => /^[0-9a-f]{32}$/u.test(name))
      .filter((name) => name !== "e".repeat(32));
    const sweep = await owner.sweep({ minimumAgeS: 3600 });
    expect(sweep.candidates).toEqual([]);
    expect([...sweep.preserved].sort()).toEqual(
      [
        "staging/operator-notes",
        `trash/${"e".repeat(32)}`,
        `trash/${"f".repeat(31)}`,
        `trash/${String(young)}`,
        "trash/not-a-cache-name",
      ].sort(),
    );
    expect((await readdir(cache(state.root, "trash"))).length).toBe(4);
  } finally {
    await release(state);
  }
});

// Kills: classing the claimed tree as a different one after a remount renumbers the device, and reporting it removed.
test.each(["in place", "already moved to trash"] as const)(
  "a generation whose device changed is kept and reported unknown %s",
  async (stage) => {
    const { state, fill } = await retained();
    try {
      const claim = claimFor(await fill());
      const info = await lstat(entry(state.root), { bigint: true });
      const remounted = `linux-v1:${String(info.dev + 1n)}:${String(info.ino)}`;
      if (stage === "already moved to trash") {
        const { dependencies } = await openLease(state, "interrupted-collector");
        await dependencies.discard(tuple);
      }
      const trashed = await readdir(cache(state.root, "trash"));
      expect(await restarted(state.root).remove({ ...claim, generation: remounted })).toBe(
        "unknown",
      );
      expect(await exists(join(entry(state.root), "manifest.json"))).toBe(stage === "in place");
      expect(await readdir(cache(state.root, "trash"))).toEqual(trashed);
      expect(await restarted(state.root).remove(claim)).toBe("removed");
    } finally {
      await release(state);
    }
  },
);

// Kills: sweeping staging an orphaned fetch unit may still have mounted, before reclaimOrphanedUnits proves it gone.
test("a sweep preserves staging while a fetch unit is listed and still reclaims trash", async () => {
  const { state, fill } = await retained();
  try {
    await fill();
    const { dependencies } = await openLease(state, "discarding-lease");
    await dependencies.discard(tuple);
    const [trashed] = await readdir(cache(state.root, "trash"));
    const kept = "d".repeat(32);
    await mkdir(cache(state.root, "staging", kept), { mode: 0o700 });
    await writeFile(
      join(state.root, "podman-hook"),
      `if [ "$5" = ps ]; then /usr/bin/printf '%s\\n' cell.fetch-orphan; exit 0; fi\n`,
    );
    const owner = restarted(state.root);
    expect(await owner.sweep({ minimumAgeS: 0 })).toEqual({
      candidates: [`trash/${String(trashed)}`],
      removed: [`trash/${String(trashed)}`],
      preserved: [`staging/${kept}`],
      failed: [],
    });
    await writeFile(join(state.root, "podman-hook"), `if [ "$5" = ps ]; then exit 125; fi\n`);
    expect((await owner.sweep({ minimumAgeS: 0 })).preserved).toEqual([`staging/${kept}`]);
    await rm(join(state.root, "podman-hook"));
    expect((await owner.sweep({ minimumAgeS: 0 })).removed).toEqual([`staging/${kept}`]);
  } finally {
    await release(state);
  }
});

// Kills: sweeping a replaced entry from trash while a lease container that may have it bind-mounted is listed.
test("a sweep preserves trash while a lease unit is listed and still reclaims staging", async () => {
  const { state, fill } = await retained();
  try {
    await fill();
    const { dependencies } = await openLease(state, "discarding-lease");
    await dependencies.discard(tuple);
    const [trashed] = await readdir(cache(state.root, "trash"));
    const stage = "d".repeat(32);
    await mkdir(cache(state.root, "staging", stage), { mode: 0o700 });
    await writeFile(
      join(state.root, "podman-hook"),
      `if [ "$5" = ps ]; then /usr/bin/printf '%s\\n' cell-running-lease; exit 0; fi\n`,
    );
    const owner = restarted(state.root);
    expect(await owner.sweep({ minimumAgeS: 0 })).toEqual({
      candidates: [`staging/${stage}`],
      removed: [`staging/${stage}`],
      preserved: [`trash/${String(trashed)}`],
      failed: [],
    });
    await writeFile(join(state.root, "podman-hook"), `if [ "$5" = ps ]; then exit 125; fi\n`);
    expect((await owner.sweep({ minimumAgeS: 0 })).preserved).toEqual([`trash/${String(trashed)}`]);
    await rm(join(state.root, "podman-hook"));
    expect((await owner.sweep({ minimumAgeS: 0 })).removed).toEqual([`trash/${String(trashed)}`]);
  } finally {
    await release(state);
  }
});

/**
 * Makes the fake list containers as real Podman does: a unit is listed from its create until its
 * removal, so a lease suspended for a fill, whose unit is removed, lists nothing.
 */
function inventoryHook(units: string): string {
  return [
    'case "$5" in',
    `  create) : > '${units}/'"$7" ;;`,
    `  rm) /bin/rm -f -- '${units}/'"\${10}" ;;`,
    `  ps) if [ "$8" = '{{.Names}}' ]; then /bin/ls -1 '${units}'; exit 0; fi ;;`,
    "esac",
    "",
  ].join("\n");
}

// Kills: sweeping trash that a lease unit exposed again after its fill may have bind-mounted, or keeping trash while the only lease is suspended with its unit removed.
test("trash is kept while a lease unit is listed and reclaimed while the lease is suspended", async () => {
  const state = await dependencyHarness({
    dependencyOptions: { dependencyFetcher: built, dependencyRetention: { id } },
  });
  const units = join(state.root, "units");
  try {
    await mkdir(units);
    await writeFile(join(state.root, "podman-hook"), inventoryHook(units));
    const { dependencies } = await openLease(state);
    await dependencies.suspend();
    expect((await dependencies.fill(tuple, inputs, signal)).ok).toBe(true);
    expect(await readdir(units)).toEqual([]);
    await dependencies.expose(null);
    expect(await readdir(units)).toEqual(["cell-dependency-lease"]);
    await dependencies.discard(tuple);
    const [trashed] = await readdir(cache(state.root, "trash"));
    const label = `trash/${String(trashed)}`;
    const owner = restarted(state.root);
    expect(await owner.sweep({ minimumAgeS: 0 })).toEqual({
      candidates: [],
      removed: [],
      preserved: [label],
      failed: [],
    });
    await dependencies.suspend();
    expect(await readdir(units)).toEqual([]);
    expect(await owner.sweep({ minimumAgeS: 0 })).toEqual({
      candidates: [label],
      removed: [label],
      preserved: [],
      failed: [],
    });
  } finally {
    await release(state);
  }
});

// Kills: reporting a removal, or finishing a sweep, before the renames and unlinks are made durable.
test("removal and sweep sync the cache directories they changed", async () => {
  const { state, fill } = await retained();
  const synced = spyOn(DependencyCache.prototype, "syncDirectory");
  try {
    const claim = claimFor(await fill());
    const root = await realpath(state.root);
    synced.mockClear();
    expect(await restarted(state.root).remove(claim)).toBe("removed");
    const removal = synced.mock.calls.map(([path]) => path);
    expect(removal).toContain(cache(root, "entries", tuple.namespace));
    expect(removal).toContain(cache(root, "trash"));
    await mkdir(cache(state.root, "staging", "d".repeat(32)), { mode: 0o700 });
    synced.mockClear();
    expect((await restarted(state.root).sweep({ minimumAgeS: 0 })).removed).toHaveLength(1);
    expect(synced.mock.calls.map(([path]) => path)).toEqual([cache(root, "staging")]);
  } finally {
    synced.mockRestore();
    await release(state);
  }
});

// Kills: a dry run that deletes residue or reports a candidate set the real sweep would not remove.
test("a dry-run sweep reports its candidates and deletes nothing", async () => {
  const { state, fill } = await retained();
  try {
    await fill();
    const { dependencies } = await openLease(state, "discarding-lease");
    await dependencies.discard(tuple);
    const [trashed] = await readdir(cache(state.root, "trash"));
    await mkdir(cache(state.root, "staging", "d".repeat(32)), { mode: 0o700 });
    await chmod(cache(state.root, "staging", "d".repeat(32)), 0o700);
    const owner = restarted(state.root);
    const candidates = [`staging/${"d".repeat(32)}`, `trash/${String(trashed)}`];
    expect(await owner.sweep({ minimumAgeS: 0, dryRun: true })).toEqual({
      candidates,
      removed: [],
      preserved: [],
      failed: [],
    });
    expect(await readdir(cache(state.root, "trash"))).toEqual([String(trashed)]);
    expect(await readdir(cache(state.root, "staging"))).toEqual(["d".repeat(32)]);
    expect(await owner.sweep({ minimumAgeS: 0 })).toMatchObject({
      candidates,
      removed: candidates,
    });
    expect(await readdir(cache(state.root, "trash"))).toEqual([]);
  } finally {
    await release(state);
  }
});

// Kills: accepting a negative or fractional sweep age, which would let a sweep reach residue still being written.
test.each([-1, 0.5, Number.NaN])("a sweep refuses minimum age %p", async (minimumAgeS) => {
  const { state } = await retained();
  try {
    expect(await rejectionReason(retention(state.backend).sweep({ minimumAgeS }))).toContain(
      "Dependency residue sweep minimum age must be a nonnegative integer",
    );
  } finally {
    await release(state);
  }
});

// Kills: accepting an empty, whitespace or oversized owner id that a node catalogue could not match.
test.each(["", "has space", "x".repeat(129)])(
  "owner id %p is refused at construction",
  async (bad) => {
    const state = await dependencyHarness();
    try {
      const construct = (): LinuxContainerBackend =>
        new LinuxContainerBackend({
          ...fixtureOptions(state.root),
          dependencyRetention: { id: bad },
        });
      expect(construct).toThrow("Invalid dependency retention owner");
    } finally {
      await cleanup(state.root);
    }
  },
);
