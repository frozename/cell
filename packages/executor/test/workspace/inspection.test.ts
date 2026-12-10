import { classifyInspection, type InspectedEntry, SyncReject } from "@cell/executor";
import { expect, test } from "bun:test";

const file: InspectedEntry = {
  path: "file",
  type: "file",
  size: 2,
  mtimeNs: 1_999_999n,
  mode: 0o10644,
  sha256: "a".repeat(64),
};
const link = (path: string, target: string): InspectedEntry => ({
  path,
  type: "symlink",
  mtimeNs: 0n,
  link: target,
});

// Kills: retaining raw nanoseconds, special mode bits or lister-owned object properties.
test("normalizes metadata and makes a canonical copy", () => {
  expect(
    classifyInspection([
      file,
      { path: "dir", type: "directory", mtimeNs: -1n, mode: 0o41755 },
      link("ref", "file"),
    ]),
  ).toEqual({
    entries: [
      { path: "file", type: "file", size: 2, mtime: 1, mode: 0o644, sha256: "a".repeat(64) },
      { path: "dir", type: "directory", size: 0, mtime: 0, mode: 0o755 },
      { path: "ref", type: "symlink", size: 0, mtime: 0, mode: 0, link: "file" },
    ],
    stale: [],
  });
});

// Kills: accepting unsupported entries or unrepresentable file timestamps.
test("marks unsupported entries and unsafe file times stale in byte order", () => {
  expect(
    classifyInspection([
      { ...file, path: "é", mtimeNs: -1n },
      { path: "z", type: "other" },
      { ...file, path: "big", mtimeNs: (BigInt(Number.MAX_SAFE_INTEGER) + 1n) * 1_000_000n },
    ]),
  ).toEqual({ entries: [], stale: ["big", "z", "é"] });
});

// Kills: allowing absolute, escaping, protected traversal, or self-cyclic targets.
test.each(["/absolute", "../escape", "node_modules/x", ".git/config", "ref"])(
  "marks unsafe target %s stale",
  (target) => {
    expect(classifyInspection([link("ref", target)]).stale).toEqual(["ref"]);
  },
);

// Kills: accepting a cycle between individually valid links or retaining unrelated symlinks after whole-set failure.
test("conservatively removes every symlink when the set is unsafe", () => {
  expect(classifyInspection([link("a", "b"), link("b", "a"), link("c", "file"), file])).toEqual({
    entries: [
      { path: "file", type: "file", size: 2, mtime: 1, mode: 0o644, sha256: "a".repeat(64) },
    ],
    stale: ["a", "b", "c"],
  });
});

// Kills: accepting protected, invalid, duplicate, or malformed lister entries.
test("rejects invalid lister output", () => {
  for (const entries of [
    [{ path: "NoDe_Modules", type: "other" }],
    [{ path: "../escape", type: "other" }],
    [file, file],
    [{ ...file, size: -1 }],
  ]) {
    expect(() => classifyInspection(entries as InspectedEntry[])).toThrow(SyncReject);
  }
});
