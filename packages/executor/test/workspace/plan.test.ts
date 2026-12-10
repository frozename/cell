import type { ManifestEntry } from "@cell/contract";

import { calculatePlan } from "@cell/executor";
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
test("a fresh workspace needs its files", () => {
  expect(calculatePlan([], [file], "plan")).toEqual({ planId: "plan", need: ["file"], remove: [] });
});

// Kills: retransferring unchanged entries.
test("an unchanged workspace needs no entries", () => {
  expect(calculatePlan([file], [file], "plan").need).toEqual([]);
});

// Kills: overlooking content and mode changes.
test("content and mode changes need updates", () => {
  expect(calculatePlan([file], [{ ...file, sha256: "b".repeat(64) }], "plan").need).toEqual([
    "file",
  ]);
  expect(calculatePlan([file], [{ ...file, mode: 0o600 }], "plan").need).toEqual(["file"]);
});

// Kills: retaining removed or type-replaced entries.
test("removed and type-replaced paths are removed", () => {
  expect(calculatePlan([file], [], "plan").remove).toEqual(["file"]);
  expect(
    calculatePlan(
      [file],
      [{ path: "file", type: "directory", size: 0, mtime: 1000, mode: 0o755 }],
      "plan",
    ),
  ).toEqual({ planId: "plan", need: ["file"], remove: ["file"] });
});

// Kills: ignoring symlink targets or comparing their ignored mode.
test("compares symlink targets but ignores their modes", () => {
  const link: ManifestEntry = {
    path: "link",
    type: "symlink",
    size: 0,
    mtime: 1000,
    mode: 0o777,
    link: "file",
  };
  expect(calculatePlan([link], [{ ...link, mode: 0o600 }], "plan").need).toEqual([]);
  expect(calculatePlan([link], [{ ...link, link: "other" }], "plan").need).toEqual(["link"]);
});

// Kills: sorting paths with locale collation rather than UTF-8 bytes.
test("sorts changes by UTF-8 bytes", () => {
  expect(
    calculatePlan(
      [],
      [
        { ...file, path: "é" },
        { ...file, path: "z" },
      ],
      "plan",
    ).need,
  ).toEqual(["z", "é"]);
});

// Kills: dropping stale paths or returning duplicate, protected, or incorrectly ordered removals.
test("unions stale source paths into removals", () => {
  expect(calculatePlan([file], [], "plan", ["é", "file", "z", ".git/config"]).remove).toEqual([
    "file",
    "z",
    "é",
  ]);
});

// Kills: comparing protected stale components without case folding.
test("excludes mixed-case protected stale descendants", () => {
  expect(calculatePlan([], [], "plan", ["NODE_MODULES/x"]).remove).toEqual([]);
});
