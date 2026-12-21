import type {
  IsolationBackend,
  IsolationChild,
  IsolationExit,
  IsolationUnit,
  RevalidationRow,
  WorkspaceRevalidation,
  WorkspaceRevalidationRequest,
  WorkspaceTreeUsage,
} from "@cell/executor";
import type { BigIntStats } from "node:fs";

import { protectedComponent } from "@cell/backends";
import { revalidateWorkspaceTree } from "@cell/executor";
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, readdir, readlink } from "node:fs/promises";
import { join } from "node:path";

import type { SpawnSource } from "./harness.js";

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

function fakeUnit(calls: string[]): IsolationUnit {
  const killed = Promise.withResolvers<IsolationExit>();
  const statuses = new Map([
    ["/bin/true", 0],
    ["/bin/false", 1],
    ["/bin/sh\0-c\0exit 2", 2],
  ]);
  return {
    workspaceApplier: {
      inspect: () => Promise.resolve([]),
      removeEntries: () => Promise.resolve(),
      installEntries: () => Promise.resolve(),
    },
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

export function fakeBackend(options: { workspaceRoot?: string } = {}): {
  backend: IsolationBackend;
  workspaces: Set<string>;
  quarantined: Set<string>;
  spawns: SpawnSource;
} {
  const workspaces = new Set<string>();
  const quarantined = new Set<string>();
  const calls: string[] = [];
  const pendingPublish = (): Promise<boolean> => Promise.resolve(false);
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
      createWorkspace(id): Promise<string> {
        if (workspaces.has(id)) return Promise.reject(new Error("Workspace already exists"));
        workspaces.add(id);
        return Promise.resolve("/workspace/" + id);
      },
      createLease: (): Promise<IsolationUnit> => {
        calls.push("create", "start");
        return Promise.resolve(fakeUnit(calls));
      },
      hasUnfinishedWorkspacePublish: pendingPublish,
      measureWorkspaceTree: (id): Promise<WorkspaceTreeUsage | undefined> =>
        Promise.resolve(workspaces.has(id) ? { bytes: 4096, inodes: 2 } : undefined),
      removeWorkspaceTree(id): Promise<void> {
        workspaces.delete(id);
        return Promise.resolve();
      },
      async revalidateWorkspace(
        request: WorkspaceRevalidationRequest,
      ): Promise<WorkspaceRevalidation> {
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
        return revalidateWorkspaceTree(
          rows,
          request.manifest,
          request.managedViews,
          protectedComponent,
        );
      },
      adoptWorkspaceTree(donorId, newLeaseId): Promise<string> {
        if (!workspaces.has(donorId) || workspaces.has(newLeaseId))
          return Promise.reject(new Error("workspace adoption refused"));
        workspaces.delete(donorId);
        workspaces.add(newLeaseId);
        return Promise.resolve("/workspace/" + newLeaseId);
      },
      quarantineWorkspaceTree(id): Promise<void> {
        if (!workspaces.delete(id)) return Promise.reject(new Error("no such workspace"));
        quarantined.add(id);
        return Promise.resolve();
      },
      measureQuarantinedTree: (id): Promise<WorkspaceTreeUsage | undefined> =>
        Promise.resolve(quarantined.has(id) ? { bytes: 4096, inodes: 2 } : undefined),
      removeQuarantinedTree(id): Promise<void> {
        quarantined.delete(id);
        return Promise.resolve();
      },
      // No staging residue exists in this fake, so the sweep has nothing to clear.
      sweepWorkspaceStage: (): Promise<void> => Promise.resolve(),
    },
  };
}
