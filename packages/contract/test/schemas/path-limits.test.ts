import * as contract from "@cell/contract";
import { expect, test } from "bun:test";

import { execToken } from "./exec-token-fixture.js";

const maxComponentBytes = 255;
const maxPathBytes = 4095;

/** A path of exactly `bytes` bytes in components of at most 200 characters. */
function pathOf(bytes: number): string {
  const parts: string[] = [];
  let left = bytes;
  for (; left > 201; left -= 201) parts.push("d".repeat(200));
  return [...parts, "e".repeat(left)].join("/");
}

function parentsOf(path: string): string[] {
  const parts = path.split("/");
  return parts.slice(1).map((_, index) => parts.slice(0, index + 1).join("/"));
}

const directory = (path: string): contract.ManifestEntry => ({
  path,
  type: "directory",
  size: 0,
  mtime: 0,
  mode: 0o755,
});
const symlink = (path: string, link: string): contract.ManifestEntry => ({
  path,
  type: "symlink",
  size: 0,
  mtime: 0,
  mode: 0,
  link,
});
const tree = (path: string): contract.ManifestEntry[] => [...parentsOf(path), path].map(directory);

function planned(manifest: readonly contract.ManifestEntry[]): boolean {
  return contract.SyncPlanRequestSchema.safeParse({
    verb: "sync-plan",
    execToken,
    args: { manifest },
  }).success;
}

// Kills: dropping the component limit, moving it by one, or counting UTF-16 units instead of bytes.
test.each([
  ["ASCII", "a".repeat(maxComponentBytes), "a".repeat(maxComponentBytes + 1)],
  ["two-byte", "é".repeat(127) + "a", "é".repeat(128)],
  ["four-byte", "😀".repeat(63) + "abc", "😀".repeat(64)],
])("a path component is limited to 255 bytes of UTF-8: %s", (_label, longest, tooLong) => {
  expect(contract.workspacePath.safeParse(longest).success).toBe(true);
  expect(contract.workspacePath.safeParse(`src/${longest}/x`).success).toBe(true);
  expect(contract.workspacePath.safeParse(tooLong).success).toBe(false);
  expect(contract.workspacePath.safeParse(`src/${tooLong}/x`).success).toBe(false);
  expect(planned([directory(longest)])).toBe(true);
  expect(planned([directory(tooLong)])).toBe(false);
});

// Kills: dropping the path limit, moving it by one, or counting UTF-16 units instead of bytes.
test("a path is limited to 4095 bytes of UTF-8", () => {
  expect(planned(tree(pathOf(maxPathBytes)))).toBe(true);
  expect(planned(tree(pathOf(maxPathBytes + 1)))).toBe(false);
  const wide = Array.from({ length: 1365 }, () => "é").join("/");
  expect(new TextEncoder().encode(wide).length).toBe(maxPathBytes - 1);
  expect(contract.workspacePath.safeParse(wide).success).toBe(true);
  expect(contract.workspacePath.safeParse(`${wide}é`).success).toBe(false);
});

// Kills: dropping the link target limit, moving it by one, or counting UTF-16 units instead of bytes.
test.each([
  ["ASCII", pathOf(maxPathBytes), pathOf(maxPathBytes + 1)],
  ["two-byte", "é".repeat(2047) + "a", "é".repeat(2048)],
])("a link target is limited to 4095 bytes of UTF-8: %s", async (_label, longest, tooLong) => {
  expect(planned([symlink("ref", longest)])).toBe(true);
  expect(planned([symlink("ref", tooLong)])).toBe(false);
  expect(contract.ManifestEntrySchema.safeParse(symlink("ref", longest)).success).toBe(true);
  expect(contract.ManifestEntrySchema.safeParse(symlink("ref", tooLong)).success).toBe(false);
  const unpaced = (): undefined => undefined;
  expect(
    await contract.parseWorkspaceInspectionPaced([symlink("ref", longest)], unpaced),
  ).toHaveLength(1);
  expect(
    await contract.parseWorkspaceInspectionPaced([symlink("ref", tooLong)], unpaced),
  ).toBeUndefined();
});

// Kills: applying the path limits to the removal list, so that a plan could not name an entry the
// retained tree holds past them.
test("a plan may remove a path past the limits but never need one", () => {
  for (const path of ["a".repeat(maxComponentBytes + 1), pathOf(maxPathBytes + 1)]) {
    const plan = { planId: "plan-a", need: [], remove: [path] };
    expect(contract.SyncPlanResponseSchema.safeParse(plan).success).toBe(true);
    expect(
      contract.SyncPlanResponseSchema.safeParse({ ...plan, need: [path], remove: [] }).success,
    ).toBe(false);
  }
});

// Kills: applying the path limits to observed listings, which would fail a reply about an existing entry.
test("a listing may report a path past the limits", () => {
  const paths = [pathOf(maxPathBytes + 1)];
  expect(contract.FsResponseSchema.safeParse({ op: "list", paths }).success).toBe(true);
  expect(
    contract.WriteBackRefusalSchema.safeParse({ path: paths[0], reason: "denied-path" }).success,
  ).toBe(true);
});
