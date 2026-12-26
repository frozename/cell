import type { ManifestEntry } from "@cell/contract";

import { revalidateWorkspaceTree, type RevalidationRow, WorkPacer } from "@cell/executor";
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
test("taints a non-empty nested node_modules", async () => {
  const rows = [
    directory("src"),
    directory("src/a"),
    protectedRow("src/a/node_modules", "directory", false),
  ];
  expect(
    await revalidateWorkspaceTree(rows, [], [], isProtected, new WorkPacer(() => undefined)),
  ).toEqual({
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
])("taints a nested .git as %s empty=%s", async (node, empty) => {
  const rows = [directory("a"), protectedRow("a/.git", node, empty)];
  expect(
    await revalidateWorkspaceTree(rows, [], [], isProtected, new WorkPacer(() => undefined)),
  ).toEqual({
    verdict: "tainted",
    reason: "protected-component",
    path: "a/.git",
  });
});

// Kills: an empty root .git slipping through the view allowance.
test("taints a root .git", async () => {
  expect(
    await revalidateWorkspaceTree(
      [protectedRow(".git")],
      [],
      [],
      isProtected,
      new WorkPacer(() => undefined),
    ),
  ).toEqual({
    verdict: "tainted",
    reason: "protected-component",
    path: ".git",
  });
});

// Kills: comparing protected names loosely instead of folding case.
test.each([".git", ".GIT", ".Git", "node_modules", "NODE_MODULES", "Node_Modules", "nOde_modules"])(
  "taints protected name %s at nested depth",
  async (name) => {
    const rows = [directory("x"), protectedRow(`x/${name}`)];
    expect(
      await revalidateWorkspaceTree(rows, [], [], isProtected, new WorkPacer(() => undefined)),
    ).toEqual({
      verdict: "tainted",
      reason: "protected-component",
      path: `x/${name}`,
    });
  },
);

// Kills: accepting a view name that is not exactly lowercase node_modules.
test.each(["NODE_MODULES", "Node_Modules", "nOde_Modules"])(
  "taints a root view named %s",
  async (name) => {
    expect(
      await revalidateWorkspaceTree(
        [protectedRow(name)],
        [],
        [],
        isProtected,
        new WorkPacer(() => undefined),
      ),
    ).toEqual({
      verdict: "tainted",
      reason: "protected-component",
      path: name,
    });
  },
);

// Kills: rejecting the empty root mount point or a declared member's empty view.
test("returns clean with the root and declared member views", async () => {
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
  expect(
    await revalidateWorkspaceTree(
      rows,
      manifest,
      ["packages/a"],
      isProtected,
      new WorkPacer(() => undefined),
    ),
  ).toEqual({
    verdict: "clean",
    manifest,
  });
});

// Kills: member views being accepted without a declaration.
test("taints an undeclared member node_modules", async () => {
  const rows = [
    directory("packages"),
    directory("packages/b"),
    protectedRow("packages/b/node_modules"),
  ];
  expect(
    await revalidateWorkspaceTree(
      rows,
      [],
      ["packages/a"],
      isProtected,
      new WorkPacer(() => undefined),
    ),
  ).toEqual({
    verdict: "tainted",
    reason: "protected-component",
    path: "packages/b/node_modules",
  });
});

// Kills: skipping the empty probe on the root view.
test("taints a non-empty root node_modules", async () => {
  expect(
    await revalidateWorkspaceTree(
      [protectedRow("node_modules", "directory", false)],
      [],
      [],
      isProtected,
      new WorkPacer(() => undefined),
    ),
  ).toEqual({ verdict: "tainted", reason: "protected-component", path: "node_modules" });
});

// Kills: treating a symlink named node_modules as a view instead of a protected symlink row.
test("taints a symlink named node_modules", async () => {
  expect(
    await revalidateWorkspaceTree(
      [protectedRow("node_modules", "symlink", false)],
      [],
      [],
      isProtected,
      new WorkPacer(() => undefined),
    ),
  ).toEqual({ verdict: "tainted", reason: "protected-component", path: "node_modules" });
});

// Kills: resolving a link target against the root instead of the link's parent, or skipping it.
test.each(["../../etc", "/abs", "a/../../x", "x/node_modules/y", "node_modules/f", "a/b/../../.."])(
  "taints an escaping or protected-crossing symlink %s",
  async (link) => {
    expect(
      await revalidateWorkspaceTree(
        [symlink("l", link)],
        [],
        [],
        isProtected,
        new WorkPacer(() => undefined),
      ),
    ).toEqual({
      verdict: "tainted",
      reason: "escaping-symlink",
      path: "l",
    });
  },
);

// Kills: checking each link lexically on its own, so a chain through another
// link in the same tree (d -> . then e -> d/..) escapes the root unflagged.
test("taints a symlink that escapes only through another symlink in the tree", async () => {
  const rows = [symlink("d", "."), symlink("e", "d/..")];
  expect(
    await revalidateWorkspaceTree(rows, [], [], isProtected, new WorkPacer(() => undefined)),
  ).toEqual({
    verdict: "tainted",
    reason: "escaping-symlink",
    path: "e",
  });
  const nested = [directory("a"), symlink("a/up", ".."), symlink("x", "a/up/a/up/..")];
  expect(
    await revalidateWorkspaceTree(nested, [], [], isProtected, new WorkPacer(() => undefined)),
  ).toMatchObject({
    verdict: "tainted",
    reason: "escaping-symlink",
  });
});

// Kills: an unbounded walk over a symlink loop, or a loop passing as safe.
test("taints a symlink loop instead of resolving it forever", async () => {
  const rows = [symlink("p", "q/x"), symlink("q", "p/y")];
  expect(
    await revalidateWorkspaceTree(rows, [], [], isProtected, new WorkPacer(() => undefined)),
  ).toEqual({
    verdict: "tainted",
    reason: "escaping-symlink",
    path: "p",
  });
});

// Kills: tainting a chain whose every hop stays inside the root.
test("accepts a symlink chain that resolves inside the root", async () => {
  const manifest: ManifestEntry[] = [
    { path: "a", type: "directory", size: 0, mtime: 0, mode: 0o755 },
    { path: "a/self", type: "symlink", size: 0, mtime: 0, mode: 0, link: "." },
    { path: "l", type: "symlink", size: 0, mtime: 0, mode: 0, link: "a/self/self/.." },
  ];
  const rows = [directory("a"), symlink("a/self", "."), symlink("l", "a/self/self/..")];
  expect(
    await revalidateWorkspaceTree(rows, manifest, [], isProtected, new WorkPacer(() => undefined)),
  ).toEqual({
    verdict: "clean",
    manifest,
  });
});

// Kills: empty link targets passing as safe.
test("taints a symlink with an empty target", async () => {
  expect(
    await revalidateWorkspaceTree(
      [symlink("l", "")],
      [],
      [],
      isProtected,
      new WorkPacer(() => undefined),
    ),
  ).toEqual({
    verdict: "tainted",
    reason: "escaping-symlink",
    path: "l",
  });
});

// Kills: marking an inside-target symlink as escaping.
test("accepts a symlink resolving inside the root", async () => {
  const manifest: ManifestEntry[] = [
    { path: "sibling", type: "directory", size: 0, mtime: 0, mode: 0o755 },
    { path: "sibling/file", type: "file", size: 4, mtime: 2, mode: 0o640, sha256: dataHash },
    { path: "l", type: "symlink", size: 0, mtime: 0, mode: 0, link: "sibling/file" },
  ];
  const rows = [directory("sibling"), file("sibling/file"), symlink("l", "sibling/file")];
  expect(
    await revalidateWorkspaceTree(rows, manifest, [], isProtected, new WorkPacer(() => undefined)),
  ).toEqual({
    verdict: "clean",
    manifest,
  });
});

// Kills: reporting a hardlink as a hashed file row.
test("taints a hardlink row", async () => {
  expect(
    await revalidateWorkspaceTree(
      [{ path: "h", type: "hardlink" }],
      [],
      [],
      isProtected,
      new WorkPacer(() => undefined),
    ),
  ).toEqual({
    verdict: "tainted",
    reason: "hardlink",
    path: "h",
  });
});

// Kills: a special file passing as a regular manifest entry.
test("taints a special file row", async () => {
  expect(
    await revalidateWorkspaceTree(
      [{ path: "fifo", type: "other" }],
      [],
      [],
      isProtected,
      new WorkPacer(() => undefined),
    ),
  ).toEqual({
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
])("taints %# as setuid", async (row) => {
  expect(
    await revalidateWorkspaceTree([row], [], [], isProtected, new WorkPacer(() => undefined)),
  ).toEqual({
    verdict: "tainted",
    reason: "setuid",
    path: row.path,
  });
});

// Kills: tainting inherited directory setgid, which the manifest tolerates.
test("tolerates a setgid directory", async () => {
  expect(
    await revalidateWorkspaceTree(
      [directory("d", 0o2755)],
      [directoryEntry],
      [],
      isProtected,
      new WorkPacer(() => undefined),
    ),
  ).toEqual({ verdict: "clean", manifest: [directoryEntry] });
});

// Kills: returning the stored manifest instead of the recomputed one.
test("reports drift for changed content and returns the recomputed manifest", async () => {
  const stored = [{ ...fileEntry, sha256: "0".repeat(64) }];
  expect(
    await revalidateWorkspaceTree(
      [file("f")],
      stored,
      [],
      isProtected,
      new WorkPacer(() => undefined),
    ),
  ).toEqual({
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
])("reports drift for a %s", async (_name, stored) => {
  const verdict = await revalidateWorkspaceTree(
    [file("f")],
    stored,
    [],
    isProtected,
    new WorkPacer(() => undefined),
  );
  expect(verdict.verdict).toBe("drift");
});

// Kills: a clean verdict for a stored manifest that merely parses.
test.each([undefined, "garbage", 42, [{ path: "f", type: "file" }], [fileEntry, fileEntry]])(
  "reports unproven for an unreadable stored manifest %#",
  async (stored) => {
    expect(
      await revalidateWorkspaceTree(
        [file("f")],
        stored,
        [],
        isProtected,
        new WorkPacer(() => undefined),
      ),
    ).toEqual({
      verdict: "unproven",
      reason: "manifest-unreadable",
    });
  },
);

// Kills: silently dropping unrepresentable entries from the verdict path.
// Kills: dropping the unrepresentable paths, so the adopter's first sync never removes them.
test("reports drift for unrepresentable entries and names them as stale", async () => {
  const rows = [file("f"), file("sticky", 0o1640)];
  expect(
    await revalidateWorkspaceTree(
      rows,
      [fileEntry],
      [],
      isProtected,
      new WorkPacer(() => undefined),
    ),
  ).toEqual({
    verdict: "drift",
    manifest: [fileEntry],
    stale: ["sticky"],
  });
});

const staleRows: [string, RevalidationRow][] = [
  ["a sticky file", file("sticky", 0o1640)],
  ["a pre-1970 file", { ...file("old"), mtimeNs: -1_000_000n } as RevalidationRow],
  ["a schema-invalid symlink", symlink("bad", "a//b")],
];

// Kills: a donor that never committed a manifest being adopted as drift because
// one of its entries is stale; the stored manifest is checked before stale rows.
test.each(
  staleRows.flatMap(([name, row]) =>
    [undefined, "garbage", [{ path: "f", type: "file" }]].flatMap((stored) => [
      [`${name} after`, [file("f"), row], stored] as const,
      [`${name} before`, [row, file("f")], stored] as const,
    ]),
  ),
)(
  "reports unproven for an unreadable stored manifest with %s an entry",
  async (_name, rows, stored) => {
    expect(
      await revalidateWorkspaceTree(rows, stored, [], isProtected, new WorkPacer(() => undefined)),
    ).toEqual({
      verdict: "unproven",
      reason: "manifest-unreadable",
    });
  },
);

// Kills: skipping managedViews validation.
test.each(["a/../b", "x y", "./a", "a//b", "node_modules/x", ".hidden/a", "a/.git"])(
  "reports unproven for invalid managed view %j",
  async (view) => {
    expect(
      await revalidateWorkspaceTree(
        [file("f")],
        [fileEntry],
        [view],
        isProtected,
        new WorkPacer(() => undefined),
      ),
    ).toEqual({
      verdict: "unproven",
      reason: "manifest-unreadable",
    });
  },
);
