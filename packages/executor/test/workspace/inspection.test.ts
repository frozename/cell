import { type InspectedEntry, SyncReject, WorkPacer } from "@cell/executor";
import { expect, test } from "bun:test";

import { classifyInspection } from "#workspace-inspection";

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
test("normalizes metadata and makes a canonical copy", async () => {
  expect(
    await classifyInspection(
      [file, { path: "dir", type: "directory", mtimeNs: -1n, mode: 0o40755 }, link("ref", "file")],
      new WorkPacer(() => undefined),
    ),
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
test("marks unsupported entries and unsafe file times stale in byte order", async () => {
  expect(
    await classifyInspection(
      [
        { ...file, path: "é", mtimeNs: -1n },
        { path: "z", type: "other" },
        { ...file, path: "big", mtimeNs: (BigInt(Number.MAX_SAFE_INTEGER) + 1n) * 1_000_000n },
      ],
      new WorkPacer(() => undefined),
    ),
  ).toEqual({ entries: [], stale: ["big", "z", "é"] });
});

// Kills: allowing absolute, escaping, protected traversal, or self-cyclic targets.
test.each(["/absolute", "../escape", "node_modules/x", ".git/config", "ref"])(
  "marks unsafe target %s stale",
  async (target) => {
    expect(
      (await classifyInspection([link("ref", target)], new WorkPacer(() => undefined))).stale,
    ).toEqual(["ref"]);
  },
);

// Kills: accepting a cycle between individually valid links or retaining unrelated symlinks after whole-set failure.
test("conservatively removes every symlink when the set is unsafe", async () => {
  expect(
    await classifyInspection(
      [link("a", "b"), link("b", "a"), link("c", "file"), file],
      new WorkPacer(() => undefined),
    ),
  ).toEqual({
    entries: [
      { path: "file", type: "file", size: 2, mtime: 1, mode: 0o644, sha256: "a".repeat(64) },
    ],
    stale: ["a", "b", "c"],
  });
});

// Kills: accepting protected, invalid, duplicate, or malformed lister entries.
test("rejects invalid lister output", async () => {
  for (const entries of [
    [{ path: "NoDe_Modules", type: "other" }],
    [{ path: "../escape", type: "other" }],
    [file, file],
    [{ ...file, size: -1 }],
  ]) {
    expect(
      await classifyInspection(entries as InspectedEntry[], new WorkPacer(() => undefined)).catch(
        (error: unknown) => error,
      ),
    ).toBeInstanceOf(SyncReject);
  }
});

// Kills: accepting stale descendants of missing or symlink parents.
test("rejects stale paths without retained directory parents", async () => {
  for (const parents of [[], [link("parent", "file"), file]]) {
    expect(
      await classifyInspection(
        [...parents, { path: "parent/child", type: "other" }],
        new WorkPacer(() => undefined),
      ).catch((error: unknown) => error),
    ).toBeInstanceOf(SyncReject);
  }
});

// Kills: masking special file bits and directory setuid or sticky bits into retained metadata.
test("marks special modes stale while retaining inherited directory setgid", async () => {
  for (const mode of [0o1000, 0o2000, 0o4000]) {
    expect(
      (await classifyInspection([{ ...file, mode: mode | 0o644 }], new WorkPacer(() => undefined)))
        .stale,
    ).toEqual(["file"]);
  }
  for (const mode of [0o1000, 0o4000]) {
    expect(
      (
        await classifyInspection(
          [{ path: "dir", type: "directory", mtimeNs: 0n, mode }],
          new WorkPacer(() => undefined),
        )
      ).stale,
    ).toEqual(["dir"]);
  }
  expect(
    await classifyInspection(
      [{ path: "dir", type: "directory", mtimeNs: 0n, mode: 0o2755 }],
      new WorkPacer(() => undefined),
    ),
  ).toEqual({
    entries: [{ path: "dir", type: "directory", size: 0, mtime: 0, mode: 0o755 }],
    stale: [],
  });
});

// Kills: excluding zero and the maximum safe millisecond from file timestamps.
test("retains file timestamp boundaries", async () => {
  const result = await classifyInspection(
    [
      { ...file, path: "zero", mtimeNs: 0n },
      { ...file, path: "max", mtimeNs: BigInt(Number.MAX_SAFE_INTEGER) * 1_000_000n },
    ],
    new WorkPacer(() => undefined),
  );
  expect(result.entries.map((entry) => entry.mtime)).toEqual([0, Number.MAX_SAFE_INTEGER]);
  expect(result.stale).toEqual([]);
});

// Kills: bypassing individual symlink validation and discarding an unrelated valid link.
test("retains a valid link beside an unsafe link", async () => {
  expect(
    await classifyInspection(
      [file, link("good", "file"), link("bad", "../escape")],
      new WorkPacer(() => undefined),
    ),
  ).toEqual({
    entries: [
      { path: "file", type: "file", size: 2, mtime: 1, mode: 0o644, sha256: "a".repeat(64) },
      { path: "good", type: "symlink", size: 0, mtime: 0, mode: 0, link: "file" },
    ],
    stale: ["bad"],
  });
});

// Kills: sorting stale paths by UTF-16 instead of UTF-8 bytes.
test("orders astral stale paths after high BMP paths", async () => {
  expect(
    (
      await classifyInspection(
        [
          { path: "😀", type: "other" },
          { path: "\uFFFF", type: "other" },
        ],
        new WorkPacer(() => undefined),
      )
    ).stale,
  ).toEqual(["\uFFFF", "😀"]);
});

const directory = (path: string): InspectedEntry => ({
  path,
  type: "directory",
  mtimeNs: 0n,
  mode: 0o755,
});
/** The directories of a chain `count` deep, parents first, with 200-byte names. */
const chain = (count: number): string[] =>
  Array.from({ length: count }, (_, depth) =>
    Array.from({ length: depth + 1 }, () => "d".repeat(200)).join("/"),
  );

// Kills: refusing the whole inspection for an entry past the path limits, or keeping such an entry
// in the snapshot, where no manifest could describe it.
test("marks entries past the path limits stale, with everything below them", async () => {
  const paths = chain(22);
  const deepest = paths.at(-1) ?? "";
  const wide = "w".repeat(256);
  const rows = [
    ...paths.map(directory),
    { ...file, path: `${deepest}/file` },
    link(`${deepest}/ref`, "file"),
    { path: `${deepest}/special`, type: "other" as const },
    directory(wide),
    { ...file, path: `${wide}/file` },
    file,
  ];
  const { entries, stale } = await classifyInspection(rows, new WorkPacer(() => undefined));
  expect(entries.map(({ path }) => path)).toEqual([...paths.slice(0, 20), "file"]);
  expect(stale).toEqual([
    ...paths.slice(20),
    `${deepest}/file`,
    `${deepest}/ref`,
    `${deepest}/special`,
    wide,
    `${wide}/file`,
  ]);
});

// Kills: accepting a stale descendant of an entry past the limits that is not a directory.
test("rejects a stale path below a file past the path limits", async () => {
  const wide = "w".repeat(256);
  expect(
    await classifyInspection(
      [
        { ...file, path: wide },
        { path: `${wide}/child`, type: "other" },
      ],
      new WorkPacer(() => undefined),
    ).catch((error: unknown) => error),
  ).toBeInstanceOf(SyncReject);
});

// Kills: refusing an inspection for a link target past the limit instead of removing the link.
test("marks a link with a target past the limit stale beside a valid link", async () => {
  expect(
    await classifyInspection(
      [file, link("good", "file"), link("long", "a".repeat(4096))],
      new WorkPacer(() => undefined),
    ),
  ).toEqual({
    entries: [
      { path: "file", type: "file", size: 2, mtime: 1, mode: 0o644, sha256: "a".repeat(64) },
      { path: "good", type: "symlink", size: 0, mtime: 0, mode: 0, link: "file" },
    ],
    stale: ["long"],
  });
});
