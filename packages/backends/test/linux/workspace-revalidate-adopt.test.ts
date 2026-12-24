import type { ManifestEntry } from "@cell/contract";
import type {
  SuspectRevalidation,
  WorkspaceAdoptionAttempt,
  WorkspaceRevalidationRequest,
} from "@cell/executor";

import { isMoveUnsettled } from "@cell/executor";
import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { lstat, mkdir, readdir, readFile, realpath, writeFile } from "node:fs/promises";
import { join } from "node:path";

import type { CommandRequest, CommandResult, LinuxContainerBackend } from "#linux-backend";

import { cleanup, harness } from "./harness.js";

const key = (id: string): string => createHash("sha256").update(id).digest("hex");

const launches = (log: string): number =>
  log.split("\n").filter((line) => line === "unshare").length;

function request(
  manifest: unknown = [],
  managedViews: readonly string[] = [],
): WorkspaceRevalidationRequest {
  return { leaseId: "donor", manifest, managedViews };
}

async function manifestEntry(workspace: string, path: string): Promise<ManifestEntry> {
  const stat = await lstat(join(workspace, path), { bigint: true });
  const bytes = await readFile(join(workspace, path));
  return {
    path,
    type: "file",
    size: Number(stat.size),
    mtime: Number(stat.mtimeNs / 1_000_000n),
    mode: Number(stat.mode & 0o777n),
    sha256: createHash("sha256").update(bytes).digest("hex"),
  };
}

interface DonorState {
  readonly backend: LinuxContainerBackend;
  readonly root: string;
  readonly parent: string;
  readonly donor: string;
  readonly argvLog: string;
}

async function withDonor(run: (state: DonorState) => Promise<void>): Promise<void> {
  const state = await harness({ workspaceSync: true });
  try {
    const parent = await realpath(join(state.root, "workspaces"));
    const donor = join(parent, "donor");
    await mkdir(donor);
    await writeFile(join(donor, "kept"), "data");
    await writeFile(state.argvLog, "");
    await run({ ...state, parent, donor });
  } finally {
    await cleanup(state.root);
  }
}

async function exists(path: string): Promise<boolean> {
  return await lstat(path).then(
    () => true,
    () => false,
  );
}

/** A failed attempt compared by what the caller acts on: its verdict and whether it settled. */
function summary(attempt: WorkspaceAdoptionAttempt): unknown {
  return attempt.kind === "failed"
    ? {
        kind: "failed",
        verdict: attempt.verdict?.verdict,
        unsettled: isMoveUnsettled(attempt.error),
      }
    : attempt;
}

// Kills: a second helper launch on an adopting acquire, a rename that skips the walk, or an
// adoption that leaves the donor's stage residue behind or sweeps another lease's stage key.
test("a clean donor is revalidated, renamed and swept in one helper launch", async () => {
  await withDonor(async ({ backend, root, parent, donor, argvLog }) => {
    const manifest = [await manifestEntry(donor, "kept")];
    await mkdir(join(parent, ".stage", key("donor")), { recursive: true, mode: 0o700 });
    await writeFile(join(parent, ".stage", key("donor"), "residue"), "x");
    await mkdir(join(parent, ".stage", key("other")), { mode: 0o700 });
    await writeFile(argvLog, "");
    expect(await backend.revalidateAndAdoptWorkspaceTree(request(manifest), "adopted")).toEqual({
      kind: "adopted",
      verdict: { verdict: "clean", manifest },
      workspaceRoot: join(root, "workspaces", "adopted"),
    });
    const log = await readFile(argvLog, "utf8");
    expect(launches(log)).toBe(1);
    expect(log).toContain(`\nrevalidate-adopt\n${parent}\n${key("donor")}\ndonor\nadopted\n`);
    expect(await Bun.file(join(parent, "adopted", "kept")).text()).toBe("data");
    expect(await exists(donor)).toBe(false);
    expect(await readdir(join(parent, ".stage"))).toEqual([key("other")]);
  });
});

// Kills: comparing the stored manifest with itself, or refusing a drifted but clean tree.
test("a drifted donor is adopted with the recomputed manifest", async () => {
  await withDonor(async ({ backend, parent, donor }) => {
    const stored = [{ ...(await manifestEntry(donor, "kept")), sha256: "0".repeat(64) }];
    const attempt = await backend.revalidateAndAdoptWorkspaceTree(request(stored), "adopted");
    expect(attempt.kind).toBe("adopted");
    expect(attempt.verdict?.verdict).toBe("drift");
    expect(await exists(join(parent, "adopted", "kept"))).toBe(true);
  });
});

// Kills: renaming a tainted tree before the verdict, or launching a second helper to refuse it.
test("a tainted donor is refused in its one launch and never renamed", async () => {
  await withDonor(async ({ backend, parent, donor, argvLog }) => {
    await mkdir(join(donor, "a/.git"), { recursive: true });
    expect(await backend.revalidateAndAdoptWorkspaceTree(request(), "adopted")).toEqual({
      kind: "refused",
      verdict: { verdict: "tainted", reason: "protected-component", path: "a/.git" },
    });
    expect(launches(await readFile(argvLog, "utf8"))).toBe(1);
    expect(await exists(join(donor, "kept"))).toBe(true);
    expect(await exists(join(parent, "adopted"))).toBe(false);
  });
});

// Kills: the helper deciding without the donor's managed views, which taints every member
// view mount point, or accepting a member node_modules no view manages.
test("the helper judges member node_modules against the donor's managed views", async () => {
  await withDonor(async ({ backend, parent, donor }) => {
    await mkdir(join(donor, "packages/a/node_modules"), { recursive: true });
    expect(await backend.revalidateAndAdoptWorkspaceTree(request(), "unmanaged")).toEqual({
      kind: "refused",
      verdict: {
        verdict: "tainted",
        reason: "protected-component",
        path: "packages/a/node_modules",
      },
    });
    const attempt = await backend.revalidateAndAdoptWorkspaceTree(
      request([], ["packages/a"]),
      "adopted",
    );
    expect(attempt.kind).toBe("adopted");
    expect(await exists(join(parent, "adopted", "packages/a/node_modules"))).toBe(true);
  });
});

// Kills: walking or renaming a donor whose publish marker is pending.
test("a pending publish marker refuses the donor without walking or renaming it", async () => {
  await withDonor(async ({ backend, parent, donor }) => {
    // A walked tree would report this as tainted, so the verdict proves no walk ran.
    await mkdir(join(donor, ".git"));
    await mkdir(join(parent, ".stage", key("donor")), { recursive: true, mode: 0o700 });
    await writeFile(join(parent, ".stage", `${key("donor")}.publish`), "", { mode: 0o600 });
    expect(await backend.revalidateAndAdoptWorkspaceTree(request(), "adopted")).toEqual({
      kind: "refused",
      verdict: { verdict: "unproven", reason: "publish-pending" },
    });
    expect(await exists(join(donor, "kept"))).toBe(true);
    expect(await exists(join(parent, "adopted"))).toBe(false);
  });
});

// Kills: renaming a donor whose stored manifest no verdict can trust, or reporting it ahead
// of a taint the walk finds first.
test.each<[string, boolean, SuspectRevalidation]>([
  ["unreadable", false, { verdict: "unproven", reason: "manifest-unreadable" }],
  [
    "unreadable and tainted",
    true,
    { verdict: "tainted", reason: "protected-component", path: ".git" },
  ],
])("a donor with an %s manifest is refused unrenamed", async (_name, git, verdict) => {
  await withDonor(async ({ backend, parent, donor }) => {
    await (git ? mkdir(join(donor, ".git")) : Promise.resolve());
    expect(
      await backend.revalidateAndAdoptWorkspaceTree(request([{ path: "../x" }]), "adopted"),
    ).toEqual({ kind: "refused", verdict });
    expect(await exists(join(donor, "kept"))).toBe(true);
    expect(await exists(join(parent, "adopted"))).toBe(false);
  });
});

// Kills: replacing an existing target, or reporting a refused rename as unsettled or adopted.
test("a rename onto an existing target fails settled and leaves both trees put", async () => {
  await withDonor(async ({ backend, parent, donor }) => {
    await mkdir(join(parent, "adopted"));
    const attempt = await backend.revalidateAndAdoptWorkspaceTree(request(), "adopted");
    expect(summary(attempt)).toEqual({ kind: "failed", verdict: "drift", unsettled: false });
    expect(await readdir(join(parent, "adopted"))).toEqual([]);
    expect(await exists(join(donor, "kept"))).toBe(true);
  });
});

function result(over: Partial<CommandResult>): CommandResult {
  return {
    code: 0,
    stdout: new Uint8Array(),
    stderr: new Uint8Array(),
    timedOut: false,
    outputLimitReached: false,
    streamsClosedByBound: false,
    cpuS: 0,
    peakRssKiB: 0,
    ...over,
  };
}

// Kills: reading a pre-move exit as a possible rename, any exit that may follow a rename as a
// refusal, a timed-out helper as settled, a truncated or unreadable walk as adoptable, or a
// helper's refusal as adoptable when the node's own verdict disagrees.
test.each<[string, Partial<CommandResult>, unknown]>([
  [
    "pending",
    { code: 26 },
    { kind: "refused", verdict: { verdict: "unproven", reason: "publish-pending" } },
  ],
  [
    "quota",
    { code: 21 },
    { kind: "refused", verdict: { verdict: "unproven", reason: "budget-exceeded" } },
  ],
  [
    "reject",
    { code: 20 },
    { kind: "refused", verdict: { verdict: "unproven", reason: "inspector-failed" } },
  ],
  [
    "unavailable",
    { code: 23 },
    { kind: "refused", verdict: { verdict: "unproven", reason: "inspector-failed" } },
  ],
  [
    "refused rows that read clean",
    { code: 27 },
    { kind: "refused", verdict: { verdict: "unproven", reason: "inspector-failed" } },
  ],
  [
    "landed",
    { code: 0 },
    { kind: "adopted", verdict: { verdict: "clean", manifest: [] }, workspaceRoot: "" },
  ],
  ["rename failure", { code: 28 }, { kind: "failed", verdict: "clean", unsettled: false }],
  ["unknown exit", { code: 1 }, { kind: "failed", verdict: undefined, unsettled: false }],
  [
    "unreadable rows",
    { code: 0, stdout: Buffer.from("not json\n") },
    { kind: "failed", verdict: undefined, unsettled: false },
  ],
  [
    "truncated rows",
    { code: 0, outputLimitReached: true },
    { kind: "failed", verdict: undefined, unsettled: false },
  ],
  [
    "timeout",
    { code: 124, timedOut: true },
    { kind: "failed", verdict: undefined, unsettled: true },
  ],
])("maps a stubbed %s helper outcome", async (_name, over, expected) => {
  const seen: CommandRequest[] = [];
  const run = (command: CommandRequest): Promise<CommandResult> => {
    seen.push(command);
    return Promise.resolve(result(over));
  };
  const state = await harness({ workspaceSync: true, internals: { run } });
  try {
    const attempt = await state.backend.revalidateAndAdoptWorkspaceTree(request(), "adopted");
    const adopted = join(state.root, "workspaces", "adopted");
    expect(summary(attempt)).toEqual(
      typeof expected === "object" && expected !== null && "workspaceRoot" in expected
        ? { ...expected, workspaceRoot: adopted }
        : expected,
    );
    // The managed views reach the helper on stdin, never on its argv.
    expect(seen.map(({ stdin }) => new TextDecoder().decode(stdin))).toEqual([
      '{"managedViews":[]}',
    ]);
  } finally {
    await cleanup(state.root);
  }
});

// Kills: renaming a slot-layout donor in one launch, which would move its tree across a
// project-quota boundary, instead of revalidating it and transferring its binding in place.
test("a slot-layout donor is revalidated, then adopted by its binding transfer", async () => {
  const state = await harness({ workspaceSlots: ["slot-0", "slot-1"], workspaceSync: true });
  try {
    for (const slot of ["slot-0", "slot-1"])
      await mkdir(join(state.root, "workspaces", slot), { recursive: true });
    await state.backend.createWorkspace("donor", "slot-0");
    await writeFile(state.argvLog, "");
    expect(
      await state.backend.revalidateAndAdoptWorkspaceTree(request(), "taker", "slot-1"),
    ).toEqual({
      kind: "adopted",
      verdict: { verdict: "clean", manifest: [] },
      workspaceRoot: join(state.root, "workspaces", "slot-0", "workspace"),
    });
    const log = await readFile(state.argvLog, "utf8");
    expect(log).toContain("\nrevalidate\n");
    expect(log).not.toContain("revalidate-adopt");
    expect(await state.backend.measureWorkspaceTree("taker")).toBeDefined();
  } finally {
    await cleanup(state.root);
  }
});
