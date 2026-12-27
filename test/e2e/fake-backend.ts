import type {
  IsolationBackend,
  IsolationChild,
  IsolationExit,
  IsolationUnit,
  RevalidationRow,
  WorkspaceAdoptionAttempt,
  WorkspaceApplier,
  WorkspaceRevalidation,
  WorkspaceRevalidationRequest,
  WorkspaceTreeUsage,
} from "@cell/executor";
import type { BigIntStats } from "node:fs";

import { protectedComponent } from "@cell/backends";
import { revalidateThenAdopt, revalidateWorkspaceTree, WorkPacer } from "@cell/executor";
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, readdir, readlink } from "node:fs/promises";
import { join } from "node:path";

import type { SpawnSource } from "./harness.js";

import { diskApplier, diskTrees } from "./fake-disk.js";

function exit(rc: number): IsolationExit {
  return { rc, cpuS: 0, peakRssKiB: 0 };
}

function emptyStream(): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start: (controller): void => {
      controller.close();
    },
  });
}

const memoryApplier: WorkspaceApplier = {
  inspect: () => Promise.resolve([]),
  removeEntries: () => Promise.resolve(),
  installEntries: () => Promise.resolve(),
};

function fakeUnit(calls: string[], workspaceApplier: WorkspaceApplier): IsolationUnit {
  const killed = Promise.withResolvers<IsolationExit>();
  const statuses = new Map([
    ["/bin/true", 0],
    ["/bin/false", 1],
    ["/bin/sh\0-c\0exit 0", 0],
    ["/bin/sh\0-c\0exit 2", 2],
  ]);
  return {
    workspaceApplier,
    async spawn({ argv, stdin }): Promise<IsolationChild> {
      calls.push("exec");
      await new Response(stdin).arrayBuffer();
      const command = argv.join("\0");
      const exited =
        command === "sleep\0" + "30"
          ? killed.promise
          : Promise.resolve(exit(statuses.get(command) ?? 127));
      return { stdout: emptyStream(), stderr: emptyStream(), exited };
    },
    kill: (): Promise<void> => {
      killed.resolve(exit(137));
      return Promise.resolve();
    },
    cleanup: (): Promise<void> => {
      calls.push("rm");
      return Promise.resolve();
    },
  };
}

function leafNode(stat: BigIntStats): "directory" | "file" | "symlink" | "other" {
  if (stat.isDirectory()) return "directory";
  if (stat.isFile()) return "file";
  if (stat.isSymbolicLink()) return "symlink";
  return "other";
}

async function digest(path: string): Promise<string> {
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    return createHash("sha256")
      .update(await handle.readFile())
      .digest("hex");
  } finally {
    await handle.close();
  }
}

// Mirrors the no-follow helper: lstat and readdir only, never stat or realpath,
// and never descend into a symlink or a protected name.
async function walkRows(directory: string, prefix: string, rows: RevalidationRow[]): Promise<void> {
  for (const name of await readdir(directory)) {
    const full = join(directory, name);
    const path = prefix + name;
    const stat = await lstat(full, { bigint: true });
    if (protectedComponent(name)) {
      rows.push({
        path,
        type: "protected",
        node: leafNode(stat),
        empty: stat.isDirectory() && (await readdir(full)).length === 0,
      });
      continue;
    }
    if (stat.isDirectory()) {
      rows.push({
        path,
        type: "directory",
        mode: Number(stat.mode & 0o7777n),
        mtimeNs: stat.mtimeNs,
      });
      await walkRows(full, `${path}/`, rows);
    } else if (stat.isSymbolicLink()) {
      rows.push({ path, type: "symlink", mtimeNs: stat.mtimeNs, link: await readlink(full) });
    } else if (stat.isFile()) {
      if (stat.nlink > 1n) {
        rows.push({ path, type: "hardlink" });
        continue;
      }
      rows.push({
        path,
        type: "file",
        size: Number(stat.size),
        mode: Number(stat.mode & 0o7777n),
        mtimeNs: stat.mtimeNs,
        sha256: await digest(full),
      });
    } else {
      rows.push({ path, type: "other" });
    }
  }
}

type FakeOptions = {
  /** Where revalidation walks retained trees. */
  workspaceRoot?: string;
  /** Write each lease's tree under workspaceRoot, so a released tree can be revalidated and adopted. */
  disk?: boolean;
};

export function fakeBackend(options: FakeOptions = {}): {
  backend: IsolationBackend;
  workspaces: Set<string>;
  quarantined: Set<string>;
  spawns: SpawnSource;
} {
  const workspaces = new Set<string>();
  const quarantined = new Set<string>();
  const calls: string[] = [];
  const pendingPublish = (): Promise<boolean> => Promise.resolve(false);
  const root = options.disk === true ? options.workspaceRoot : undefined;
  const trees = root === undefined ? undefined : diskTrees(root);
  const revalidate = async (
    request: WorkspaceRevalidationRequest,
  ): Promise<WorkspaceRevalidation> => {
    const root = options.workspaceRoot;
    if (root === undefined) return { verdict: "unproven", reason: "inspector-failed" };
    try {
      if (await pendingPublish()) return { verdict: "unproven", reason: "publish-pending" };
    } catch {
      return { verdict: "unproven", reason: "publish-pending" };
    }
    const rows: RevalidationRow[] = [];
    try {
      await walkRows(join(root, request.leaseId), "", rows);
    } catch {
      return { verdict: "unproven", reason: "inspector-failed" };
    }
    return await revalidateWorkspaceTree(
      rows,
      request.manifest,
      request.managedViews,
      protectedComponent,
      new WorkPacer(() => undefined),
    );
  };
  const adopt = async (donorId: string, newLeaseId: string): Promise<string> => {
    if (!workspaces.has(donorId) || workspaces.has(newLeaseId))
      throw new Error("workspace adoption refused");
    await trees?.adopt(donorId, newLeaseId);
    workspaces.delete(donorId);
    workspaces.add(newLeaseId);
    return "/workspace/" + newLeaseId;
  };
  return {
    workspaces,
    quarantined,
    spawns: {
      mark: (): number => calls.length,
      between: (from, to) => Promise.resolve(calls.slice(from, to)),
    },
    backend: {
      flavour: "linux-container",
      probe: () => Promise.resolve({ available: true, detail: "ready" }),
      async createWorkspace(id): Promise<string> {
        if (workspaces.has(id)) throw new Error("Workspace already exists");
        await trees?.create(id);
        workspaces.add(id);
        return "/workspace/" + id;
      },
      createLease: ({ leaseId }): Promise<IsolationUnit> => {
        calls.push("create", "start");
        const applier = root === undefined ? memoryApplier : diskApplier(join(root, leaseId));
        return Promise.resolve(fakeUnit(calls, applier));
      },
      hasUnfinishedWorkspacePublish: pendingPublish,
      measureWorkspaceTree: (id): Promise<WorkspaceTreeUsage | undefined> =>
        Promise.resolve(workspaces.has(id) ? { bytes: 4096, inodes: 2 } : undefined),
      async removeWorkspaceTree(id): Promise<void> {
        await trees?.remove(id);
        workspaces.delete(id);
      },
      revalidateWorkspace: revalidate,
      adoptWorkspaceTree: adopt,
      revalidateAndAdoptWorkspaceTree: (request, newLeaseId): Promise<WorkspaceAdoptionAttempt> =>
        revalidateThenAdopt(
          () => revalidate(request),
          () => adopt(request.leaseId, newLeaseId),
        ),
      async quarantineWorkspaceTree(id): Promise<void> {
        if (!workspaces.has(id)) throw new Error("no such workspace");
        await trees?.quarantine(id);
        workspaces.delete(id);
        quarantined.add(id);
      },
      measureQuarantinedTree: (id): Promise<WorkspaceTreeUsage | undefined> =>
        Promise.resolve(quarantined.has(id) ? { bytes: 4096, inodes: 2 } : undefined),
      async removeQuarantinedTree(id): Promise<void> {
        await trees?.removeQuarantined(id);
        quarantined.delete(id);
      },
      // No staging residue exists in this fake, so the sweep has nothing to clear.
      sweepWorkspaceStage: (): Promise<void> => Promise.resolve(),
    },
  };
}
