import type { ManifestEntry } from "@cell/contract";

import { revalidateWorkspaceTree, type RevalidationRow } from "@cell/executor";
import { expect, test } from "bun:test";
import { createHash } from "node:crypto";

const isProtected = (name: string): boolean => {
  const folded = name.toLowerCase();
  return folded === ".git" || folded === "node_modules";
};

const dataHash = createHash("sha256").update("data").digest("hex");

function file(path: string, mode = 0o640, size = 4): RevalidationRow {
  return { path, type: "file", size, mode, mtimeNs: 2_000_000n, sha256: dataHash };
}

function directory(path: string, mode = 0o755): RevalidationRow {
  return { path, type: "directory", mode, mtimeNs: 1n };
}

function symlink(path: string, link: string): RevalidationRow {
  return { path, type: "symlink", mtimeNs: 1n, link };
}

function protectedRow(
  path: string,
  node: "directory" | "file" | "symlink" | "other" = "directory",
  empty = true,
): RevalidationRow {
  return { path, type: "protected", node, empty };
}

const fileEntry: ManifestEntry = {
  path: "f",
  type: "file",
  size: 4,
  mtime: 2,
  mode: 0o640,
  sha256: dataHash,
};

const directoryEntry: ManifestEntry = {
  path: "d",
  type: "directory",
  size: 0,
  mtime: 0,
  mode: 0o755,
};

// Kills: a nested node_modules protected row passing the managed-view check.
test("taints a non-empty nested node_modules", () => {
  const rows = [
    directory("src"),
    directory("src/a"),
    protectedRow("src/a/node_modules", "directory", false),
  ];
  expect(revalidateWorkspaceTree(rows, [], [], isProtected)).toEqual({
    verdict: "tainted",
    reason: "protected-component",
    path: "src/a/node_modules",
  });
});

// Kills: .git being accepted as a managed component anywhere in the tree.
test.each([
  ["directory" as const, true],
  ["directory" as const, false],
  ["file" as const, false],
  ["symlink" as const, false],
])("taints a nested .git as %s empty=%s", (node, empty) => {
  const rows = [directory("a"), protectedRow("a/.git", node, empty)];
  expect(revalidateWorkspaceTree(rows, [], [], isProtected)).toEqual({
    verdict: "tainted",
    reason: "protected-component",
    path: "a/.git",
  });
});

// Kills: an empty root .git slipping through the view allowance.
test("taints a root .git", () => {
  expect(revalidateWorkspaceTree([protectedRow(".git")], [], [], isProtected)).toEqual({
    verdict: "tainted",
    reason: "protected-component",
    path: ".git",
  });
});

// Kills: comparing protected names loosely instead of folding case.
test.each([".git", ".GIT", ".Git", "node_modules", "NODE_MODULES", "Node_Modules", "nOde_modules"])(
  "taints protected name %s at nested depth",
  (name) => {
    const rows = [directory("x"), protectedRow(`x/${name}`)];
    expect(revalidateWorkspaceTree(rows, [], [], isProtected)).toEqual({
      verdict: "tainted",
      reason: "protected-component",
      path: `x/${name}`,
    });
  },
);

// Kills: accepting a view name that is not exactly lowercase node_modules.
test.each(["NODE_MODULES", "Node_Modules", "nOde_Modules"])(
  "taints a root view named %s",
  (name) => {
    expect(revalidateWorkspaceTree([protectedRow(name)], [], [], isProtected)).toEqual({
      verdict: "tainted",
      reason: "protected-component",
      path: name,
    });
  },
);

// Kills: rejecting the empty root mount point or a declared member's empty view.
test("returns clean with the root and declared member views", () => {
  const manifest: ManifestEntry[] = [
    fileEntry,
    { path: "packages", type: "directory", size: 0, mtime: 0, mode: 0o755 },
    { path: "packages/a", type: "directory", size: 0, mtime: 0, mode: 0o755 },
  ];
  const rows = [
    file("f"),
    directory("packages"),
    directory("packages/a"),
    protectedRow("node_modules"),
    protectedRow("packages/a/node_modules"),
  ];
  expect(revalidateWorkspaceTree(rows, manifest, ["packages/a"], isProtected)).toEqual({
    verdict: "clean",
    manifest,
  });
});

// Kills: member views being accepted without a declaration.
test("taints an undeclared member node_modules", () => {
  const rows = [
    directory("packages"),
    directory("packages/b"),
    protectedRow("packages/b/node_modules"),
  ];
  expect(revalidateWorkspaceTree(rows, [], ["packages/a"], isProtected)).toEqual({
    verdict: "tainted",
    reason: "protected-component",
    path: "packages/b/node_modules",
  });
});

// Kills: skipping the empty probe on the root view.
test("taints a non-empty root node_modules", () => {
  expect(
    revalidateWorkspaceTree(
      [protectedRow("node_modules", "directory", false)],
      [],
      [],
      isProtected,
    ),
  ).toEqual({ verdict: "tainted", reason: "protected-component", path: "node_modules" });
});

// Kills: treating a symlink named node_modules as a view instead of a protected symlink row.
test("taints a symlink named node_modules", () => {
  expect(
    revalidateWorkspaceTree([protectedRow("node_modules", "symlink", false)], [], [], isProtected),
  ).toEqual({ verdict: "tainted", reason: "protected-component", path: "node_modules" });
});

// Kills: resolving a link target against the root instead of the link's parent, or skipping it.
test.each(["../../etc", "/abs", "a/../../x", "x/node_modules/y", "node_modules/f", "a/b/../../.."])(
  "taints an escaping or protected-crossing symlink %s",
  (link) => {
    expect(revalidateWorkspaceTree([symlink("l", link)], [], [], isProtected)).toEqual({
      verdict: "tainted",
      reason: "escaping-symlink",
      path: "l",
    });
  },
);

// Kills: empty link targets passing as safe.
test("taints a symlink with an empty target", () => {
  expect(revalidateWorkspaceTree([symlink("l", "")], [], [], isProtected)).toEqual({
    verdict: "tainted",
    reason: "escaping-symlink",
    path: "l",
  });
});

// Kills: marking an inside-target symlink as escaping.
test("accepts a symlink resolving inside the root", () => {
  const manifest: ManifestEntry[] = [
    { path: "sibling", type: "directory", size: 0, mtime: 0, mode: 0o755 },
    { path: "sibling/file", type: "file", size: 4, mtime: 2, mode: 0o640, sha256: dataHash },
    { path: "l", type: "symlink", size: 0, mtime: 0, mode: 0, link: "sibling/file" },
  ];
  const rows = [directory("sibling"), file("sibling/file"), symlink("l", "sibling/file")];
  expect(revalidateWorkspaceTree(rows, manifest, [], isProtected)).toEqual({
    verdict: "clean",
    manifest,
  });
});

// Kills: reporting a hardlink as a hashed file row.
test("taints a hardlink row", () => {
  expect(revalidateWorkspaceTree([{ path: "h", type: "hardlink" }], [], [], isProtected)).toEqual({
    verdict: "tainted",
    reason: "hardlink",
    path: "h",
  });
});

// Kills: a special file passing as a regular manifest entry.
test("taints a special file row", () => {
  expect(revalidateWorkspaceTree([{ path: "fifo", type: "other" }], [], [], isProtected)).toEqual({
    verdict: "tainted",
    reason: "special-file",
    path: "fifo",
  });
});

// Kills: dropping the setuid/sticky checks before the manifest compare.
test.each([
  file("suid", 0o4644),
  file("sgid", 0o2644),
  directory("sud", 0o4755),
  directory("sticky", 0o1755),
])("taints %# as setuid", (row) => {
  expect(revalidateWorkspaceTree([row], [], [], isProtected)).toEqual({
    verdict: "tainted",
    reason: "setuid",
    path: row.path,
  });
});

// Kills: tainting inherited directory setgid, which the manifest tolerates.
test("tolerates a setgid directory", () => {
  expect(
    revalidateWorkspaceTree([directory("d", 0o2755)], [directoryEntry], [], isProtected),
  ).toEqual({ verdict: "clean", manifest: [directoryEntry] });
});

// Kills: returning the stored manifest instead of the recomputed one.
test("reports drift for changed content and returns the recomputed manifest", () => {
  const stored = [{ ...fileEntry, sha256: "0".repeat(64) }];
  expect(revalidateWorkspaceTree([file("f")], stored, [], isProtected)).toEqual({
    verdict: "drift",
    manifest: [fileEntry],
  });
});

// Kills: skipping size or membership in the manifest compare.
test.each([
  ["different size", [{ ...fileEntry, size: 5 }] as ManifestEntry[]],
  ["missing entry", [] as ManifestEntry[]],
  [
    "extra entry",
    [
      fileEntry,
      { path: "g", type: "file", size: 4, mtime: 0, mode: 0o640, sha256: dataHash },
    ] as ManifestEntry[],
  ],
])("reports drift for a %s", (_name, stored) => {
  const verdict = revalidateWorkspaceTree([file("f")], stored, [], isProtected);
  expect(verdict.verdict).toBe("drift");
});

// Kills: a clean verdict for a stored manifest that merely parses.
test.each([undefined, "garbage", 42, [{ path: "f", type: "file" }], [fileEntry, fileEntry]])(
  "reports unproven for an unreadable stored manifest %#",
  (stored) => {
    expect(revalidateWorkspaceTree([file("f")], stored, [], isProtected)).toEqual({
      verdict: "unproven",
      reason: "manifest-unreadable",
    });
  },
);

// Kills: silently dropping unrepresentable entries from the verdict path.
test("reports drift for unrepresentable entries", () => {
  const rows = [file("f"), file("sticky", 0o1640)];
  expect(revalidateWorkspaceTree(rows, [fileEntry], [], isProtected)).toEqual({
    verdict: "drift",
    manifest: [fileEntry],
  });
});

// Kills: skipping managedViews validation.
test.each(["a/../b", "x y", "./a", "a//b", "node_modules/x", ".hidden/a", "a/.git"])(
  "reports unproven for invalid managed view %j",
  (view) => {
    expect(revalidateWorkspaceTree([file("f")], [fileEntry], [view], isProtected)).toEqual({
      verdict: "unproven",
      reason: "manifest-unreadable",
    });
  },
);
