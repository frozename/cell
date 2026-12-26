import type { ManifestEntry } from "@cell/contract";

import { calculatePlan, WorkPacer } from "@cell/executor";
import { expect, test } from "bun:test";

const file: ManifestEntry = {
  path: "file",
  type: "file",
  size: 1,
  mtime: 1000,
  mode: 0o644,
  sha256: "a".repeat(64),
};

// Kills: treating a fresh workspace as already synchronized.
test("a fresh workspace needs its files", async () => {
  expect(await calculatePlan([], [file], "plan", new WorkPacer(() => undefined))).toEqual({
    planId: "plan",
    need: ["file"],
    remove: [],
  });
});

// Kills: retransferring unchanged entries.
test("an unchanged workspace needs no entries", async () => {
  expect(
    (await calculatePlan([file], [file], "plan", new WorkPacer(() => undefined))).need,
  ).toEqual([]);
});

// Kills: overlooking content and mode changes.
test("content and mode changes need updates", async () => {
  expect(
    (
      await calculatePlan(
        [file],
        [{ ...file, sha256: "b".repeat(64) }],
        "plan",
        new WorkPacer(() => undefined),
      )
    ).need,
  ).toEqual(["file"]);
  expect(
    (
      await calculatePlan(
        [file],
        [{ ...file, mode: 0o600 }],
        "plan",
        new WorkPacer(() => undefined),
      )
    ).need,
  ).toEqual(["file"]);
});

// Kills: retaining removed or type-replaced entries.
test("removed and type-replaced paths are removed", async () => {
  expect((await calculatePlan([file], [], "plan", new WorkPacer(() => undefined))).remove).toEqual([
    "file",
  ]);
  expect(
    await calculatePlan(
      [file],
      [{ path: "file", type: "directory", size: 0, mtime: 1000, mode: 0o755 }],
      "plan",
      new WorkPacer(() => undefined),
    ),
  ).toEqual({ planId: "plan", need: ["file"], remove: ["file"] });
});

// Kills: ignoring symlink targets or comparing their ignored mode.
test("compares symlink targets but ignores their modes", async () => {
  const link: ManifestEntry = {
    path: "link",
    type: "symlink",
    size: 0,
    mtime: 1000,
    mode: 0o777,
    link: "file",
  };
  expect(
    (
      await calculatePlan(
        [link],
        [{ ...link, mode: 0o600 }],
        "plan",
        new WorkPacer(() => undefined),
      )
    ).need,
  ).toEqual([]);
  expect(
    (
      await calculatePlan(
        [link],
        [{ ...link, link: "other" }],
        "plan",
        new WorkPacer(() => undefined),
      )
    ).need,
  ).toEqual(["link"]);
});

// Kills: sorting paths with locale collation rather than UTF-8 bytes.
test("sorts changes by UTF-8 bytes", async () => {
  expect(
    (
      await calculatePlan(
        [],
        [
          { ...file, path: "é" },
          { ...file, path: "z" },
        ],
        "plan",
        new WorkPacer(() => undefined),
      )
    ).need,
  ).toEqual(["z", "é"]);
});

// Kills: dropping stale paths or returning duplicate, protected, or incorrectly ordered removals.
test("unions stale source paths into removals", async () => {
  expect(
    (
      await calculatePlan([file], [], "plan", new WorkPacer(() => undefined), [
        "é",
        "file",
        "z",
        ".git/config",
      ])
    ).remove,
  ).toEqual(["file", "z", "é"]);
});

// Kills: comparing protected stale components without case folding.
test("excludes mixed-case protected stale descendants", async () => {
  expect(
    (await calculatePlan([], [], "plan", new WorkPacer(() => undefined), ["NODE_MODULES/x"]))
      .remove,
  ).toEqual([]);
});
