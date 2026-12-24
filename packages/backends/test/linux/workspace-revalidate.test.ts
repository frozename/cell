import type { ManifestEntry } from "@cell/contract";
import type { WorkspaceRevalidationRequest } from "@cell/executor";

import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  chmod,
  link,
  lstat,
  mkdir,
  readFile,
  realpath,
  symlink,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";

import {
  type CommandRequest,
  type CommandResult,
  type LinuxContainerBackend,
  runPodmanProcess,
} from "#linux-backend";

import { cleanup, harness, limits } from "./harness.js";

const dataHash = createHash("sha256").update("data").digest("hex");

function request(
  manifest: unknown = [],
  managedViews: readonly string[] = [],
): WorkspaceRevalidationRequest {
  return { leaseId: "lease", manifest, managedViews };
}

interface RevalidateState {
  readonly backend: LinuxContainerBackend;
  readonly root: string;
  readonly argvLog: string;
  readonly workspace: string;
}

async function withRevalidator(
  run: (state: RevalidateState) => Promise<void>,
  settings: Parameters<typeof harness>[0] = {},
): Promise<void> {
  const state = await harness({ workspaceSync: true, ...settings });
  try {
    const workspace = join(await realpath(join(state.root, "workspaces")), "lease");
    await mkdir(workspace);
    await run({ ...state, workspace });
  } finally {
    await cleanup(state.root);
  }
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

function capturing(captured: CommandResult[]): (request: CommandRequest) => Promise<CommandResult> {
  return async (request) => {
    const outcome = await runPodmanProcess(request);
    if (request.argv.includes("revalidate")) captured.push(outcome);
    return outcome;
  };
}

// Kills: a nested node_modules retained tree passing revalidation.
test("taints a nested node_modules tree", async () => {
  await withRevalidator(async ({ backend, workspace }) => {
    await mkdir(join(workspace, "src/a/node_modules"), { recursive: true });
    await writeFile(join(workspace, "src/a/node_modules/x.js"), "x");
    expect(await backend.revalidateWorkspace(request())).toEqual({
      verdict: "tainted",
      reason: "protected-component",
      path: "src/a/node_modules",
    });
  });
});

// Kills: .git being accepted in any form at any depth.
test.each(["directory", "file", "symlink"] as const)("taints a nested .git as %s", async (form) => {
  await withRevalidator(async ({ backend, workspace }) => {
    await mkdir(join(workspace, "a"));
    const git = join(workspace, "a/.git");
    if (form === "directory") await mkdir(git);
    else if (form === "file") await writeFile(git, "x");
    else await symlink("target", git);
    expect(await backend.revalidateWorkspace(request())).toEqual({
      verdict: "tainted",
      reason: "protected-component",
      path: "a/.git",
    });
  });
});

// Kills: an empty root .git passing as a managed component.
test("taints a root .git", async () => {
  await withRevalidator(async ({ backend, workspace }) => {
    await mkdir(join(workspace, ".git"));
    expect(await backend.revalidateWorkspace(request())).toEqual({
      verdict: "tainted",
      reason: "protected-component",
      path: ".git",
    });
  });
});

// Kills: the inspector following a symlink named node_modules into an outside directory.
test("taints a root node_modules symlink without reading the outside tree", async () => {
  const captured: CommandResult[] = [];
  await withRevalidator(
    async ({ backend, root, workspace }) => {
      const outside = join(root, "outside");
      await mkdir(outside);
      const sentinel = "outside-content";
      await writeFile(join(outside, "sentinel"), sentinel);
      await symlink(outside, join(workspace, "node_modules"));
      expect(await backend.revalidateWorkspace(request())).toEqual({
        verdict: "tainted",
        reason: "protected-component",
        path: "node_modules",
      });
      const hash = createHash("sha256").update(sentinel).digest("hex");
      for (const outcome of captured) {
        const output = new TextDecoder().decode(outcome.stdout);
        expect(output).not.toContain("sentinel");
        expect(output).not.toContain(hash);
      }
    },
    { internals: { run: capturing(captured) } },
  );
});

// Kills: hashing a multi-link file instead of reporting the hardlink.
test("taints a file hardlinked outside the tree", async () => {
  await withRevalidator(async ({ backend, root, workspace }) => {
    const outside = join(root, "outside-file");
    await writeFile(outside, "shared");
    await link(outside, join(workspace, "linked"));
    expect(await backend.revalidateWorkspace(request())).toEqual({
      verdict: "tainted",
      reason: "hardlink",
      path: "linked",
    });
  });
});

// Kills: a FIFO passing as a readable file.
test("taints a fifo", async () => {
  await withRevalidator(async ({ backend, workspace }) => {
    expect(await Bun.spawn(["/usr/bin/mkfifo", join(workspace, "fifo")]).exited).toBe(0);
    expect(await backend.revalidateWorkspace(request())).toEqual({
      verdict: "tainted",
      reason: "special-file",
      path: "fifo",
    });
  });
});

// Kills: special mode bits surviving as a hashable file row.
test("taints a setuid file", async () => {
  await withRevalidator(
    async ({ backend, workspace }) => {
      await writeFile(join(workspace, "suid"), "data");
      expect(await backend.revalidateWorkspace(request())).toEqual({
        verdict: "tainted",
        reason: "setuid",
        path: "suid",
      });
    },
    { workspaceRevalidateScript: 'set -- "$@" inspection-special-mode' },
  );
});

// Kills: a clean verdict dropping the recomputed manifest or its digests.
test("returns clean with the recomputed manifest for a retained tree", async () => {
  await withRevalidator(async ({ backend, workspace }) => {
    await mkdir(join(workspace, "node_modules"));
    await writeFile(join(workspace, "kept"), "data");
    await chmod(join(workspace, "kept"), 0o640);
    const manifest = [await manifestEntry(workspace, "kept")];
    const verdict = await backend.revalidateWorkspace(request(manifest));
    expect(verdict).toEqual({ verdict: "clean", manifest });
  });
});

// Kills: comparing the stored manifest to itself instead of the recomputed one.
test("reports drift when a retained file changed", async () => {
  await withRevalidator(async ({ backend, workspace }) => {
    await mkdir(join(workspace, "node_modules"));
    await writeFile(join(workspace, "kept"), "data");
    const stored = [{ ...(await manifestEntry(workspace, "kept")), sha256: "0".repeat(64) }];
    const verdict = await backend.revalidateWorkspace(request(stored));
    expect(verdict.verdict).toBe("drift");
    if (verdict.verdict === "drift")
      expect(verdict.manifest.find((entry) => entry.path === "kept")).toMatchObject({
        sha256: dataHash,
      });
  });
});

// Kills: a helper failure reaching the caller or surfacing as clean/drift.
test.each([
  ["inspector-failed", result({ code: 20 })],
  ["inspector-failed", result({ code: 1 })],
  ["inspector-timeout", result({ timedOut: true, code: 124 })],
  ["budget-exceeded", result({ outputLimitReached: true })],
  ["budget-exceeded", result({ code: 21 })],
  ["inspector-failed", result({ code: 0, stdout: Buffer.from("not json\n") })],
] as const)("reports unproven %s for a stubbed helper outcome", async (reason, outcome) => {
  const run = (request: CommandRequest): Promise<CommandResult> =>
    Promise.resolve(request.argv.includes("pending") ? result({ code: 0 }) : outcome);
  const state = await harness({ workspaceSync: true, internals: { run } });
  try {
    expect(await state.backend.revalidateWorkspace(request())).toEqual({
      verdict: "unproven",
      reason,
    });
  } finally {
    await cleanup(state.root);
  }
});

// Kills: a throwing run reaching the caller as a rejection.
test("reports unproven inspector-failed when the helper launch throws", async () => {
  const run = (request: CommandRequest): Promise<CommandResult> => {
    if (request.argv.includes("pending")) return Promise.resolve(result({ code: 0 }));
    throw new Error("launch failed");
  };
  const state = await harness({ workspaceSync: true, internals: { run } });
  try {
    expect(await state.backend.revalidateWorkspace(request())).toEqual({
      verdict: "unproven",
      reason: "inspector-failed",
    });
  } finally {
    await cleanup(state.root);
  }
});

const launches = (log: string): number =>
  log.split("\n").filter((line) => line === "unshare").length;

async function stageMarker(root: string): Promise<string> {
  const parent = await realpath(join(root, "workspaces"));
  const key = createHash("sha256").update("lease").digest("hex");
  await mkdir(join(parent, ".stage", key), { recursive: true, mode: 0o700 });
  return join(parent, ".stage", `${key}.publish`);
}

// Kills: a separate helper launch for the publish-marker check on every adoption.
test("a clean revalidation checks the marker and walks the tree in one helper launch", async () => {
  await withRevalidator(async ({ backend, workspace, argvLog }) => {
    await writeFile(join(workspace, "kept"), "data");
    const manifest = [await manifestEntry(workspace, "kept")];
    await writeFile(argvLog, "");
    expect(await backend.revalidateWorkspace(request(manifest))).toEqual({
      verdict: "clean",
      manifest,
    });
    const log = await readFile(argvLog, "utf8");
    expect(launches(log)).toBe(1);
    expect(log).not.toContain("\npending\n");
  });
});

// Kills: walking a tree whose publish marker is pending, or reporting its walk instead.
test("reports publish-pending without walking the tree when a marker exists", async () => {
  await withRevalidator(async ({ backend, root, workspace, argvLog }) => {
    // A walked tree would report this as tainted, so the verdict proves no walk ran.
    await mkdir(join(workspace, ".git"));
    await writeFile(await stageMarker(root), "", { mode: 0o600 });
    await writeFile(argvLog, "");
    expect(await backend.revalidateWorkspace(request())).toEqual({
      verdict: "unproven",
      reason: "publish-pending",
    });
    expect(launches(await readFile(argvLog, "utf8"))).toBe(1);
  });
});

// Kills: treating an uncheckable publish marker as proof the tree is reusable.
test("reports publish-pending without walking the tree when the marker check fails", async () => {
  await withRevalidator(async ({ backend, root, workspace }) => {
    await mkdir(join(workspace, ".git"));
    const marker = await stageMarker(root);
    await writeFile(join(root, "outside"), "", { mode: 0o600 });
    // A hardlinked marker fails the marker check: it is never read as absent.
    await link(join(root, "outside"), marker);
    expect(await backend.revalidateWorkspace(request())).toEqual({
      verdict: "unproven",
      reason: "publish-pending",
    });
  });
});

// Kills: reading the helper's pending exit as an inspector failure.
test("maps the helper's pending exit to publish-pending", async () => {
  // 26 is the workspace helper's publish-pending exit.
  const run = (): Promise<CommandResult> => Promise.resolve(result({ code: 26 }));
  const state = await harness({ workspaceSync: true, internals: { run } });
  try {
    expect(await state.backend.revalidateWorkspace(request())).toEqual({
      verdict: "unproven",
      reason: "publish-pending",
    });
  } finally {
    await cleanup(state.root);
  }
});

// Kills: the sync inspect action reporting protected names after the helper extension.
test("the inspect action still omits protected names in sync mode", async () => {
  const state = await harness({ workspaceSync: true });
  try {
    const workspace = join(state.root, "workspaces", "inspect");
    await mkdir(join(workspace, "node_modules"), { recursive: true });
    await writeFile(join(workspace, "node_modules", "x.js"), "x");
    const unit = await state.backend.createLease({
      leaseId: "inspect",
      workspaceRoot: workspace,
      kind: "check",
      limits,
    });
    try {
      const applier = unit.workspaceApplier;
      expect(applier).toBeDefined();
      expect(await applier?.inspect?.(new AbortController().signal)).toEqual([]);
    } finally {
      await unit.cleanup();
    }
  } finally {
    await cleanup(state.root);
  }
});
