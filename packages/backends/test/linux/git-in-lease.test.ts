import type { SandboxKind } from "@cell/contract";
import type { IsolationBackend, IsolationUnit } from "@cell/executor";

import { expect, test } from "bun:test";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { buildRoundTrip } from "./git-corpus.js";
import { fakePodman, FixtureRepo } from "./git-fixture.js";
import { cleanup, harness, image, limits, rejectionReason } from "./harness.js";

type State = Awaited<ReturnType<typeof harness>>;

async function leaseUnit(state: State, leaseId: string, kind: SandboxKind): Promise<IsolationUnit> {
  const workspaceRoot = join(state.root, "workspaces", leaseId);
  await mkdir(workspaceRoot, { recursive: true });
  return await state.backend.createLease({ leaseId, kind, limits, workspaceRoot });
}

/** Routes the harness's `podman run` to a fake that runs the import script with the host's Git. */
async function routeImports(state: State): Promise<string> {
  const git = await fakePodman(state.root);
  await writeFile(
    join(state.root, "podman-hook"),
    `if [ "$5" = run ]; then exec '${git.path}' "$@"; fi\n`,
  );
  return join(git.root, "calls");
}

/**
 * Like routeImports, but every import marks `started` and then waits for `release`, for at most
 * about 20 seconds so a failed test leaves no process behind.
 */
async function holdImports(state: State): Promise<{ started: string; release: string }> {
  const git = await fakePodman(state.root);
  const started = join(state.root, "import-started");
  const release = join(state.root, "import-release");
  await writeFile(
    join(state.root, "podman-hook"),
    `if [ "$5" = run ]; then /usr/bin/printf x >> '${started}'; i=0; while [ ! -e '${release}' ] && [ $i -lt 1000 ]; do /bin/sleep 0.02; i=$((i+1)); done; exec '${git.path}' "$@"; fi\n`,
  );
  return { started, release };
}

/** Waits until `count` imports have reached their container. */
async function until(path: string, count = 1): Promise<void> {
  // A fresh handle each time: a handle made before the file exists keeps reading it as empty.
  const marks = (): Promise<string> =>
    Bun.file(path)
      .text()
      .catch(() => "");
  while ((await marks()).length < count) await Bun.sleep(10);
}

// Kills: exposing the importer without the opt-in, or for a kind whose workspace arrives by sync.
test("a lease unit offers git import only when it is on and the kind is a git-in kind", async () => {
  const off = await harness();
  const on = await harness({ dependencyOptions: { gitImport: true } });
  try {
    expect("gitImport" in (await leaseUnit(off, "git-off", "terminal"))).toBe(false);
    expect("gitImport" in (await leaseUnit(on, "git-check", "check"))).toBe(false);
    expect("gitImport" in (await leaseUnit(on, "git-build", "build"))).toBe(false);
    expect("gitImport" in (await leaseUnit(on, "git-terminal", "terminal"))).toBe(true);
    expect("gitImport" in (await leaseUnit(on, "git-scratch", "scratch"))).toBe(true);
  } finally {
    await cleanup(off.root);
    await cleanup(on.root);
  }
});

// Kills: importing with an image other than the lease's, outside the backend's Podman store, or
// without the hardened importer's networkless container.
test("a terminal unit imports a bundle through the hardened importer", async () => {
  const state = await harness({ dependencyOptions: { gitImport: true } });
  try {
    const calls = await routeImports(state);
    const repo = await FixtureRepo.create(state.root, "sha1");
    const trip = await buildRoundTrip(repo);
    const unit = await leaseUnit(state, "git-import", "terminal");
    expect(await unit.gitImport?.(trip.head, trip.body)).toEqual({
      ok: true,
      head: trip.head,
      entries: trip.expected,
    });
    const run = (await Bun.file(calls).text())
      .split("\n")
      .map((line) => line.split("\0"))
      .find((argv) => argv[4] === "run");
    expect(run?.slice(0, 4)).toEqual([
      "--root",
      join(state.root, "podman", "root"),
      "--runroot",
      "/run/user/2000/cell-podman",
    ]);
    expect(run).toContain("--network=none");
    expect(run?.[run.indexOf("--") + 1]).toBe(image);
  } finally {
    await cleanup(state.root);
  }
});

// Kills: reporting a refused bundle as imported at the unit boundary.
test("a terminal unit reports the importer's refusal reason", async () => {
  const state = await harness({ dependencyOptions: { gitImport: true } });
  try {
    await routeImports(state);
    const unit = await leaseUnit(state, "git-refused", "terminal");
    expect(
      await unit.gitImport?.("a".repeat(40), new TextEncoder().encode("not a bundle\n")),
    ).toEqual({ ok: false, reason: "bundle-header" });
  } finally {
    await cleanup(state.root);
  }
});

// Kills: importing through a lease whose unit has already been released.
test("a released unit refuses to import", async () => {
  const state = await harness({ dependencyOptions: { gitImport: true } });
  try {
    const unit = await leaseUnit(state, "git-released", "terminal");
    await unit.cleanup();
    const importing = unit.gitImport?.("a".repeat(40), new Uint8Array(1)) ?? Promise.resolve();
    expect(await rejectionReason(importing)).toContain("closed");
  } finally {
    await cleanup(state.root);
  }
});

// Kills: a backend that advertises terminal or scratch provisioning without an importer.
test("the backend reports which kinds its units import git bundles for", async () => {
  const off = await harness();
  const on = await harness({ dependencyOptions: { gitImport: true } });
  const offBackend: IsolationBackend = off.backend;
  const onBackend: IsolationBackend = on.backend;
  try {
    for (const kind of ["terminal", "scratch", "check", "build"] as const)
      expect(offBackend.offersGitImport?.(kind)).toBe(false);
    expect(onBackend.offersGitImport?.("terminal")).toBe(true);
    expect(onBackend.offersGitImport?.("scratch")).toBe(true);
    expect(onBackend.offersGitImport?.("check")).toBe(false);
  } finally {
    await cleanup(off.root);
    await cleanup(on.root);
  }
});

// Kills: running imports without a backend-wide bound, so concurrent decompressing bundles
// exhaust the node's memory, or never releasing a slot after an import ends.
test("imports past the backend's concurrency bound are refused as unavailable", async () => {
  const state = await harness({ dependencyOptions: { gitImport: true, gitImportConcurrency: 1 } });
  try {
    const { started, release } = await holdImports(state);
    const repo = await FixtureRepo.create(state.root, "sha1");
    const trip = await buildRoundTrip(repo);
    const first = await leaseUnit(state, "git-first", "terminal");
    const second = await leaseUnit(state, "git-second", "scratch");
    const running = first.gitImport?.(trip.head, trip.body);
    await until(started);
    expect(await second.gitImport?.(trip.head, trip.body)).toEqual({
      ok: false,
      reason: "unavailable",
    });
    await writeFile(release, "");
    expect(await running).toMatchObject({ ok: true, head: trip.head });
    expect(await second.gitImport?.(trip.head, trip.body)).toMatchObject({ ok: true });
  } finally {
    await cleanup(state.root);
  }
});

// Kills: a default that leaves imports unbounded, or a bound that is not a positive integer.
test("the import concurrency bound defaults to two and must be a positive integer", async () => {
  for (const gitImportConcurrency of [0, -1, 1.5, Number.NaN]) {
    const failed = await harness({ dependencyOptions: { gitImport: true, gitImportConcurrency } })
      .then(async (state) => {
        await cleanup(state.root);
        return "created";
      })
      .catch((error: unknown) => String(error));
    expect(failed).toContain("gitImportConcurrency");
  }
  const state = await harness({ dependencyOptions: { gitImport: true } });
  try {
    const { started, release } = await holdImports(state);
    const repo = await FixtureRepo.create(state.root, "sha1");
    const trip = await buildRoundTrip(repo);
    const units = await Promise.all(
      ["git-a", "git-b", "git-c"].map((id) => leaseUnit(state, id, "terminal")),
    );
    const running = units
      .slice(0, 2)
      .map(
        async (unit) =>
          (await unit.gitImport?.(trip.head, trip.body)) ?? { ok: false, reason: "missing" },
      );
    await until(started, 2);
    expect(await units[2]?.gitImport?.(trip.head, trip.body)).toEqual({
      ok: false,
      reason: "unavailable",
    });
    await writeFile(release, "");
    for (const result of await Promise.all(running)) expect(result).toMatchObject({ ok: true });
  } finally {
    await cleanup(state.root);
  }
});

// Kills: an import that outlives its lease, so a release waits for the importer's timeout.
test("an aborted import stops the importer, removes its container and frees its slot", async () => {
  const state = await harness({ dependencyOptions: { gitImport: true, gitImportConcurrency: 1 } });
  try {
    const { started, release } = await holdImports(state);
    const repo = await FixtureRepo.create(state.root, "sha1");
    const trip = await buildRoundTrip(repo);
    const unit = await leaseUnit(state, "git-aborted", "terminal");
    const lifetime = new AbortController();
    const running = unit.gitImport?.(trip.head, trip.body, lifetime.signal);
    await until(started);
    lifetime.abort();
    expect(await running).toEqual({ ok: false, reason: "unavailable" });
    // The importer's forced removal falls through the hook to the harness's own fake.
    expect((await Bun.file(state.argvLog).text()).split("\n")).toContain("rm");
    await writeFile(release, "");
    const next = await leaseUnit(state, "git-after", "terminal");
    expect(await next.gitImport?.(trip.head, trip.body)).toMatchObject({ ok: true });
  } finally {
    await cleanup(state.root);
  }
});
