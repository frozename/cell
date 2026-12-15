import type { ManifestEntry } from "@cell/contract";

import { expect } from "bun:test";
import { createHash } from "node:crypto";
import { chmod, lstat, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getgid, getuid } from "node:process";

import { LinuxContainerBackend } from "#linux-backend";

import { realPodmanGate, realPodmanTest } from "./preflight.js";

const ready = await realPodmanGate();
const test = realPodmanTest(ready);

const image =
  "docker.io/library/redis@sha256:6b645a37f49b0546582468706b32e71a8b7fbb5ba4583d0f9e27a8004716b738";

async function withBackend(
  leaseId: string,
  run: (backend: LinuxContainerBackend, workspaceRoot: string) => Promise<void>,
): Promise<void> {
  const uid = getuid?.();
  const gid = getgid?.();
  if (uid === undefined || gid === undefined) throw new Error("Linux identity unavailable");
  const root = join(tmpdir(), "cell-podman-integration");
  const parent = join(root, "workspaces");
  const dependencyRoot = join(root, "dependencies");
  const backend = new LinuxContainerBackend({
    root,
    workspaceRoot: parent,
    dependencyRoot,
    podmanPath: "/usr/bin/podman",
    imageAllowlist: [image],
    envAllowlist: [],
    home: join(root, "podman", "home"),
    configHome: join(root, "podman", "config"),
    containersConfig: join(root, "podman", "containers.conf"),
    serviceUid: uid,
    serviceGid: gid,
    identityProvider: (): { uid: number; gid: number } => ({ uid, gid }),
  });
  const workspace = join(parent, leaseId);
  await mkdir(dependencyRoot, { recursive: true });
  await mkdir(join(workspace, "node_modules"), { recursive: true });
  try {
    await run(backend, workspace);
  } finally {
    await backend.removeWorkspaceTree(leaseId);
  }
}

// Kills: the no-follow inspector treating a nested node_modules as an ordinary tree.
test("revalidation taints a nested node_modules", async () => {
  const leaseId = "revalidate-tainted";
  await withBackend(leaseId, async (backend, workspaceRoot) => {
    await mkdir(join(workspaceRoot, "pkg/node_modules"), { recursive: true });
    await writeFile(join(workspaceRoot, "pkg/node_modules/x.js"), "x");
    expect(await backend.revalidateWorkspace({ leaseId, manifest: [], managedViews: [] })).toEqual({
      verdict: "tainted",
      reason: "protected-component",
      path: "pkg/node_modules",
    });
  });
}, 60_000);

// Kills: a matching retained tree failing revalidation, or the manifest being trusted from storage.
test("revalidation returns clean with the recomputed manifest", async () => {
  const leaseId = "revalidate-clean";
  await withBackend(leaseId, async (backend, workspaceRoot) => {
    await writeFile(join(workspaceRoot, "kept"), "data");
    await chmod(join(workspaceRoot, "kept"), 0o640);
    const stat = await lstat(join(workspaceRoot, "kept"), { bigint: true });
    const manifest: ManifestEntry[] = [
      {
        path: "kept",
        type: "file",
        size: Number(stat.size),
        mtime: Number(stat.mtimeNs / 1_000_000n),
        mode: Number(stat.mode & 0o777n),
        sha256: createHash("sha256").update("data").digest("hex"),
      },
    ];
    expect(await backend.revalidateWorkspace({ leaseId, manifest, managedViews: [] })).toEqual({
      verdict: "clean",
      manifest,
    });
  });
}, 60_000);
