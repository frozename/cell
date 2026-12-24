import type { SandboxKind } from "@cell/contract";
import type { IsolationUnit } from "@cell/executor";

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
