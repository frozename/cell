import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { chmod, lstat, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { fakeBackend } from "./e2e/fake-backend.js";

const dataHash = createHash("sha256").update("data").digest("hex");

async function withRoot(run: (root: string) => Promise<void>): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "cell-fake-revalidate-"));
  try {
    await run(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

// Kills: the fake backend accepting an unmanaged nested node_modules.
test("taints a nested node_modules in a retained workspace", async () => {
  await withRoot(async (root) => {
    const { backend } = fakeBackend({ workspaceRoot: root });
    await mkdir(join(root, "lease/src/a/node_modules"), { recursive: true });
    await writeFile(join(root, "lease/src/a/node_modules/x.js"), "x");
    expect(
      await backend.revalidateWorkspace?.({ leaseId: "lease", manifest: [], managedViews: [] }),
    ).toEqual({
      verdict: "tainted",
      reason: "protected-component",
      path: "src/a/node_modules",
    });
  });
});

// Kills: the fake backend trusting a tree that matches no stored manifest.
test("returns clean for a matching retained tree", async () => {
  await withRoot(async (root) => {
    const { backend } = fakeBackend({ workspaceRoot: root });
    await mkdir(join(root, "lease/node_modules"), { recursive: true });
    await writeFile(join(root, "lease/kept"), "data");
    const stat = await lstat(join(root, "lease/kept"), { bigint: true });
    const manifest = [
      {
        path: "kept",
        type: "file",
        size: Number(stat.size),
        mtime: Number(stat.mtimeNs / 1_000_000n),
        mode: Number(stat.mode & 0o777n),
        sha256: dataHash,
      },
    ] as const;
    expect(
      await backend.revalidateWorkspace?.({ leaseId: "lease", manifest, managedViews: [] }),
    ).toEqual({ verdict: "clean", manifest });
  });
});

// Kills: the fake backend comparing the stored manifest to itself.
test("reports drift for changed content", async () => {
  await withRoot(async (root) => {
    const { backend } = fakeBackend({ workspaceRoot: root });
    await mkdir(join(root, "lease/node_modules"), { recursive: true });
    await writeFile(join(root, "lease/kept"), "data");
    const manifest = [
      { path: "kept", type: "file", size: 4, mtime: 0, mode: 0o644, sha256: "0".repeat(64) },
    ];
    const verdict = await backend.revalidateWorkspace?.({
      leaseId: "lease",
      manifest,
      managedViews: [],
    });
    expect(verdict?.verdict).toBe("drift");
    if (verdict?.verdict === "drift")
      expect(verdict.manifest.find((entry) => entry.path === "kept")).toMatchObject({
        sha256: dataHash,
      });
  });
});

// Kills: the fake backend following a protected symlink and reading outside content.
test("taints an escaping node_modules symlink without reading outside", async () => {
  await withRoot(async (root) => {
    const { backend } = fakeBackend({ workspaceRoot: root });
    const outside = join(root, "outside");
    await mkdir(join(outside, "sub"), { recursive: true });
    await writeFile(join(outside, "sub/sentinel"), "outside-content");
    await chmod(outside, 0o000);
    try {
      await mkdir(join(root, "lease"));
      await symlink(outside, join(root, "lease/node_modules"));
      expect(
        await backend.revalidateWorkspace?.({ leaseId: "lease", manifest: [], managedViews: [] }),
      ).toEqual({ verdict: "tainted", reason: "protected-component", path: "node_modules" });
    } finally {
      await chmod(outside, 0o755);
    }
  });
});

// Kills: the fake backend claiming a verdict with no workspace root to inspect.
test("reports unproven without a workspaceRoot", async () => {
  const { backend } = fakeBackend();
  expect(
    await backend.revalidateWorkspace?.({ leaseId: "lease", manifest: [], managedViews: [] }),
  ).toEqual({ verdict: "unproven", reason: "inspector-failed" });
});
