import type { DependencyFetcher } from "@cell/backends";
import type { DependencyPreparer, FillOutcome } from "@cell/executor";

import { expect, spyOn, test } from "bun:test";
import { mkdirSync, renameSync } from "node:fs";
import { chmod, lstat, readdir, readFile, realpath, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { getgid, getuid, kill } from "node:process";

import { LinuxContainerBackend } from "#linux-backend";
import { publishDependencyTree } from "#linux-dependency-tree";
import { type MoveExit, type MoveRunner, runMoveProcess } from "#linux-workspace-move-process";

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
import { portableDependencyFilesystem } from "./dependency-helper-fixture.js";
import { cleanup, rejectionReason } from "./harness.js";

type Request = Parameters<MoveRunner>[0];
type Runner = (request: Request) => Promise<MoveExit>;
type Action = "publish" | "discard";

const otherKey = { ...tuple, cacheKey: "c".repeat(64) };
const otherNamespace = { ...tuple, client: "other", namespace: "d".repeat(64) };
const outOfUse = "Dependency cache entry is out of use";

const built: DependencyFetcher = async ({ staging }) => {
  await writeModules(staging);
  return { ok: true };
};

interface Ending {
  readonly state: Fixture;
  readonly dependencies: DependencyPreparer;
  /** Runs the next helper of an action in place of the real runner. */
  readonly next: Record<Action, Runner[]>;
  readonly fill: (address?: typeof tuple, until?: AbortSignal) => Promise<FillOutcome>;
}

/** The dependency action a helper launch carries, and the arguments after it. */
function launched({ argv }: Request): { action: string | undefined; args: readonly string[] } {
  const at = argv.findIndex((arg) => arg.endsWith("/dependency-helper.ts"));
  return { action: argv[at + 1], args: argv.slice(at + 2) };
}

/** A lease whose cache helpers run for real unless the test queued a runner of its own. */
async function ending(): Promise<Ending> {
  const next: Record<Action, Runner[]> = { publish: [], discard: [] };
  const state = await dependencyHarness({
    internals: {
      runMove: (request) => {
        const { action } = launched(request);
        const queued = action === "publish" || action === "discard" ? next[action] : [];
        return (queued.shift() ?? runMoveProcess)(request);
      },
    },
    dependencyOptions: {
      dependencyRetention: { id: "cache" },
      dependencyFetcher: built,
    },
  });
  const { dependencies } = await openLease(state);
  await dependencies.suspend();
  return {
    state,
    dependencies,
    next,
    fill: (address = tuple, until = signal) => dependencies.fill(address, inputs, until),
  };
}

function cache(state: Fixture, ...parts: string[]): string {
  return join(state.root, "dependency-cache", ...parts);
}

async function present(path: string): Promise<boolean> {
  return await lstat(path).then(
    () => true,
    () => false,
  );
}

async function clean(state: Fixture): Promise<void> {
  await relax(cache(state));
  await cleanup(state.root);
}

/** Runs the body with the service log captured, and returns the lines logged. */
async function logged(body: () => Promise<void>): Promise<string[]> {
  const log = spyOn(console, "error").mockImplementation(() => undefined);
  try {
    await body();
    return log.mock.calls.map(String);
  } finally {
    log.mockRestore();
  }
}

const unconfirmed: Runner = () => Promise.resolve({ kind: "unconfirmed" });

// Kills: reporting a fill as aborted although its helper published the entry, so nothing records it.
test("a publish that landed as its fill was aborted is returned as filled", async () => {
  const { state, dependencies, next, fill } = await ending();
  try {
    const aborted = new AbortController();
    next.publish.push(async ({ signal: _signal, ...request }) => {
      const end = await runMoveProcess(request);
      aborted.abort();
      return end;
    });
    const filled = await fill(tuple, aborted.signal);
    if (!filled.ok) throw new Error(filled.detail);
    expect(await dependencies.checkEntry(tuple, filled.manifestSha256, "full")).toBe("valid");
    expect(await readdir(cache(state, "staging"))).toEqual([]);
  } finally {
    await clean(state);
  }
});

// Kills: leaving an entry in place whose publish was reported as failed.
test("a publish that was stopped after it moved its tree leaves no entry", async () => {
  const { state, next, fill } = await ending();
  try {
    next.publish.push(async (request) => {
      await runMoveProcess(request);
      return { kind: "stopped" };
    });
    expect(await fill()).toMatchObject({ ok: false, reason: "unavailable" });
    expect(await present(entry(state.root))).toBe(false);
    expect(await readdir(cache(state, "trash"))).toHaveLength(1);
    expect(await readdir(cache(state, "staging"))).toEqual([]);
    expect(await fill()).toMatchObject({ ok: true });
  } finally {
    await clean(state);
  }
});

// Kills: returning from an aborted fill while a process of its publish helper still runs.
test("an aborted publish returns only once every process of its helper has ended", async () => {
  const { state, fill } = await ending();
  try {
    const pid = join(state.root, "helper.pid");
    await writeFile(
      join(state.root, "podman-hook"),
      `case "$*" in *dependency-helper.ts\\ publish\\ *)
        /bin/sleep 60 & /usr/bin/printf '%s' "$!" > '${pid}.new'; /bin/mv '${pid}.new' '${pid}'
        wait ;;
      esac\n`,
    );
    const aborted = new AbortController();
    const filling = fill(tuple, aborted.signal);
    while (!(await present(pid))) await Bun.sleep(5);
    aborted.abort();
    expect(await filling).toMatchObject({ ok: false, reason: "aborted" });
    const helper = Number(await readFile(pid, "utf8"));
    expect(helper).toBeGreaterThan(1);
    expect(() => kill(helper, 0)).toThrow();
    expect(await readdir(cache(state, "staging"))).toEqual([]);
    expect(await present(entry(state.root))).toBe(false);
  } finally {
    await clean(state);
  }
});

// Kills: reusing a key whose publish helper may still run, letting that helper publish later,
// removing the staging it may still use, or refusing any other key with it.
test("a key whose publish helper may still run is out of use until a restart", async () => {
  const { state, dependencies, next, fill } = await ending();
  try {
    let late: Request | undefined;
    next.publish.push((request) => {
      late = request;
      return Promise.resolve({ kind: "unconfirmed" });
    });
    const lines = await logged(async () => {
      expect(await fill()).toMatchObject({ ok: false, reason: "unavailable" });
    });
    expect(lines).toEqual([
      `Dependency cache entry ${tuple.cacheKey} is out of use until a restart: its publish helper may still run`,
    ]);
    expect(await readdir(cache(state, "staging"))).toHaveLength(1);
    expect(await fill()).toMatchObject({ ok: false, reason: "unavailable" });
    expect(await rejectionReason(dependencies.checkEntry(tuple, "0".repeat(64), "fast"))).toContain(
      outOfUse,
    );
    expect(await rejectionReason(dependencies.discard(tuple))).toContain(outOfUse);
    expect(await fill(otherKey)).toMatchObject({ ok: true });
    expect(await fill(otherNamespace)).toMatchObject({ ok: true });

    if (late === undefined) throw new Error("no publish was requested");
    const { signal: _signal, ...request } = late;
    expect(await runMoveProcess(request)).toMatchObject({ kind: "exited", code: 6 });
    expect(await present(entry(state.root))).toBe(false);
    const kept = (await readdir(cache(state, "staging"))).map((name) => `staging/${name}`);
    expect(kept).toHaveLength(1);
    const now = await state.backend.dependencyRetention?.sweep({ minimumAgeS: 0 });
    expect(now).toMatchObject({ removed: [], preserved: kept });

    const restarted = new LinuxContainerBackend({
      ...fixtureOptions(state.root),
      dependencyRetention: { id: "cache" },
      dependencyFetcher: built,
    });
    const { dependencies: again } = await openLease({ ...state, backend: restarted }, "next-lease");
    await again.suspend();
    expect(await again.fill(tuple, inputs, signal)).toMatchObject({ ok: true });
    const later = await restarted.dependencyRetention?.sweep({ minimumAgeS: 0 });
    expect(later).toMatchObject({ removed: kept, preserved: [] });
  } finally {
    await clean(state);
  }
});

// Kills: removing the staging of a publish helper that may still run when it cannot be renamed.
test("a staging directory that cannot be renamed is kept as it is", async () => {
  const { state, next, fill } = await ending();
  const parent = cache(state, "staging");
  try {
    let staged: readonly string[] = [];
    next.publish.push(async () => {
      staged = (await readdir(parent, { recursive: true })).sort();
      await chmod(parent, 0o500);
      return { kind: "unconfirmed" };
    });
    await logged(async () => {
      expect(await fill()).toMatchObject({ ok: false, reason: "unavailable" });
    });
    await chmod(parent, 0o700);
    expect(staged.length).toBeGreaterThan(1);
    expect((await readdir(parent, { recursive: true })).sort()).toEqual([...staged]);
    await state.backend.dependencyRetention?.sweep({ minimumAgeS: 0 });
    expect((await readdir(parent, { recursive: true })).sort()).toEqual([...staged]);
  } finally {
    await chmod(parent, 0o700);
    await clean(state);
  }
});

// Kills: mounting the tree of an entry whose helper may still move or replace it, or retiring a
// lease whose earlier view was of that entry.
test("a view of a key that is out of use is not mounted again", async () => {
  const { state, dependencies, next, fill } = await ending();
  const view = { ...tuple, members: [] };
  const mounts = async (): Promise<string[]> =>
    (await readFile(state.argvLog, "utf8"))
      .split("\n")
      .filter((arg) => arg.includes(":/workspace/node_modules"));
  try {
    expect(await fill()).toMatchObject({ ok: true });
    await writeFile(state.argvLog, "");
    await dependencies.expose(view);
    const mounted = await mounts();
    expect(mounted).toHaveLength(1);
    expect(mounted[0]).toStartWith(await realpath(entry(state.root)));
    const previous = dependencies.currentViews();
    expect(previous).toEqual(view);

    await dependencies.suspend();
    next.publish.push(unconfirmed);
    await logged(async () => {
      expect(await fill()).toMatchObject({ ok: false, reason: "unavailable" });
    });
    expect(await present(entry(state.root))).toBe(true);
    await writeFile(state.argvLog, "");
    await dependencies.expose(previous);
    expect((await mounts()).filter((arg) => arg.includes(tuple.cacheKey))).toEqual([]);
    expect(dependencies.currentViews()).toBeNull();

    await dependencies.suspend();
    expect(await fill(otherKey)).toMatchObject({ ok: true });
    await dependencies.expose({ ...otherKey, members: [] });
    expect(dependencies.currentViews()).toEqual({ ...otherKey, members: [] });
    expect(await rejectionReason(dependencies.expose(view))).toContain("source is absent");
    expect(dependencies.currentViews()).toEqual({ ...otherKey, members: [] });
  } finally {
    await clean(state);
  }
});

// Kills: holding a namespace, or its allowance, for a publish that was given up as unconfirmed.
test("a namespace stays available after a publish in it could not be confirmed", async () => {
  const { state, next, fill } = await ending();
  try {
    next.publish.push(unconfirmed);
    await logged(async () => {
      const outcomes = await Promise.all([fill(), fill(otherKey)]);
      expect(outcomes.map(({ ok }) => ok).sort()).toEqual([false, true]);
    });
  } finally {
    await clean(state);
  }
});

// Kills: using a key again after a discard whose helper may still move the entry away.
test("a key whose discard helper may still run is out of use", async () => {
  const { state, dependencies, next, fill } = await ending();
  try {
    expect(await fill()).toMatchObject({ ok: true });
    next.discard.push(unconfirmed);
    const lines = await logged(async () => {
      expect(await rejectionReason(dependencies.discard(tuple))).toContain(
        "Dependency cache discard unavailable",
      );
    });
    expect(lines).toEqual([
      `Dependency cache entry ${tuple.cacheKey} is out of use until a restart: its discard helper may still run`,
    ]);
    expect(await rejectionReason(dependencies.discard(tuple))).toContain(outOfUse);
    expect(await fill()).toMatchObject({ ok: false, reason: "unavailable" });
    expect(await fill(otherKey)).toMatchObject({ ok: true });
  } finally {
    await clean(state);
  }
});

// Kills: treating a discard that was stopped, with its end proven, as one that may still run.
test("a key stays in use after a discard whose helper was stopped", async () => {
  const { state, dependencies, next, fill } = await ending();
  try {
    expect(await fill()).toMatchObject({ ok: true });
    next.discard.push(() => Promise.resolve({ kind: "stopped" }));
    expect(await rejectionReason(dependencies.discard(tuple))).toContain("discard unavailable");
    expect(await rejectionReason(dependencies.discard(tuple))).toBe("resolved");
    expect(await fill()).toMatchObject({ ok: true });
  } finally {
    await clean(state);
  }
});

// Kills: leaving a key in use when the tree of its failed publish could not be moved away.
test("a key is out of use when a failed publish cannot be withdrawn", async () => {
  const { state, next, fill } = await ending();
  try {
    next.publish.push(async (request) => {
      await runMoveProcess(request);
      return { kind: "stopped" };
    });
    next.discard.push(() => Promise.resolve({ kind: "stopped" }));
    const lines = await logged(async () => {
      expect(await fill()).toMatchObject({ ok: false });
    });
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("is out of use until a restart: Dependency cache discard");
    expect(await fill()).toMatchObject({ ok: false, reason: "unavailable" });
    expect(await fill(otherKey)).toMatchObject({ ok: true });
  } finally {
    await clean(state);
  }
});

type Loss = "gone" | "replaced" | "refused";

/** Publishes in this process, and loses the staged tree or refuses its move just before the swap. */
function losing(loss: Loss): Runner {
  return async (request) => {
    const [staging, namespace, cacheKey, trash] = launched(request).args;
    const [uid, gid] = [getuid?.(), getgid?.()];
    if (
      staging === undefined ||
      namespace === undefined ||
      cacheKey === undefined ||
      trash === undefined ||
      uid === undefined ||
      gid === undefined
    )
      throw new Error("not a publish");
    const fs = portableDependencyFilesystem();
    const move = fs.moveEntry.bind(fs);
    let refused = false;
    fs.moveEntry = (parent, name, destination, leaf): void => {
      if (loss === "refused" && leaf === cacheKey && !refused) {
        refused = true;
        throw new Error("the move is refused");
      }
      move(parent, name, destination, leaf);
    };
    const plan = { inputs: ["package.json", "bun.lock"], members: [] };
    const failure = await publishDependencyTree(
      fs,
      staging,
      namespace,
      cacheKey,
      trash,
      plan,
      { uid, gid },
      () => {
        if (loss === "refused") return;
        renameSync(staging, `${staging}-away`);
        if (loss === "replaced") mkdirSync(staging);
      },
    ).then(
      () => "published",
      (error: unknown) => String(error),
    );
    expect(failure).toContain(
      {
        gone: "Dependency staging is gone",
        replaced: "Dependency staging was replaced",
        refused: "the move is refused",
      }[loss],
    );
    return { kind: "stopped" };
  };
}

// Kills: moving a valid entry aside for a replacement that is gone, or not putting it back when the
// replacement cannot take its place.
test.each<Loss>(["gone", "replaced", "refused"])(
  "a publish keeps the entry in place when its replacement is %s",
  async (loss) => {
    const { state, dependencies, next, fill } = await ending();
    try {
      const filled = await fill();
      if (!filled.ok) throw new Error(filled.detail);
      const { ino } = await lstat(entry(state.root));
      next.publish.push(losing(loss));
      expect(await fill()).toMatchObject({ ok: false });
      expect((await lstat(entry(state.root))).ino).toBe(ino);
      expect(await dependencies.checkEntry(tuple, filled.manifestSha256, "full")).toBe("valid");
    } finally {
      await clean(state);
    }
  },
);
