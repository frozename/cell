import { KeyedMap } from "@cell/contract/untrusted";
import { type ArchiveEntry, type ContentSource, WorkPacer } from "@cell/executor";
import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { chdir, getgid, getuid } from "node:process";

import { collectDependencyInputs, decodeDependencyInputs } from "#linux-dependency-inputs";
import { publishDependencyTree } from "#linux-dependency-tree";
import { DEFAULT_GIT_IMPORT_LIMITS } from "#linux-git-bundle";
import { importedEntries, parseObjectBatch, treeRows } from "#linux-git-tree";
import { WorkspaceInput } from "#linux-workspace-input";
import { encodeWantedFiles } from "#linux-workspace-inspect-input";
import { entry, parseInspectionRows } from "#linux-workspace-inspect-process";
import {
  batchHeader,
  frameLength,
  publicationPermitByte,
  workspaceUpload,
} from "#linux-workspace-protocol";
import { revalidationRow } from "#linux-workspace-revalidate";

import { relax } from "./dependency-fixtures.js";
import { portableDependencyFilesystem } from "./dependency-helper-fixture.js";
import { bytes, concat, withScratch } from "./git-fixture.js";
import { useMark, watchMarks } from "./untrusted-marks.js";
import { portableWorkspaceFilesystem } from "./workspace-helper-fixture.js";

const pacer = (): WorkPacer => new WorkPacer(() => undefined);
const word = (): string => `mark${randomUUID().replaceAll("-", "")}`;

/** Runs the work and gives the places in this package that handed a marked text to the engine. */
async function placesOf(marks: readonly string[], work: () => Promise<void>): Promise<string[]> {
  const places: string[] = [];
  const stop = watchMarks(marks, (place) => places.push(place));
  try {
    for (const mark of marks) useMark(mark);
    const controls = places.splice(0).map((place) => place.split(" ", 1)[0]);
    expect(controls).toEqual(marks.flatMap(() => ["Map", "Set", "fromEntries", "parse"]));
    await work();
  } finally {
    stop();
  }
  return own(places);
}

/** The other packages have tests of their own. */
function own(places: readonly string[]): string[] {
  return places.filter((place) => place.includes("packages/backends/src/"));
}

const oid = (char: string): string => char.repeat(40);

function batchObject(id: string, type: string, data: Uint8Array): Uint8Array {
  return concat(bytes(`${id} ${type} ${String(data.byteLength)}\n`), data, bytes("\n"));
}

function treeObject(entries: readonly (readonly [string, string, string])[]): Uint8Array {
  const parts = entries.flatMap(([mode, name, id]) => [
    bytes(`${mode} ${name}\0`),
    Uint8Array.from(Buffer.from(id, "hex")),
  ]);
  return concat(...parts);
}

// Kills: an engine table or JSON.parse in the Git tree walk, or in the check of its links, that is
// given a name, a link target or an object id of the client.
test("a Git tree reaches no engine table", async () => {
  const mark = word();
  const [head, root, sub, file, link, up] = ["1", "2", "3", "4", "5", "6"].map(oid) as [
    string,
    string,
    string,
    string,
    string,
    string,
  ];
  const batch = concat(
    batchObject(head, "commit", bytes(`tree ${root}\n\nwork\n`)),
    batchObject(
      root,
      "tree",
      treeObject([
        ["40000", mark, sub],
        ["120000", `${mark}-link`, link],
      ]),
    ),
    batchObject(
      sub,
      "tree",
      treeObject([
        ["100644", `${mark}.ts`, file],
        ["120000", `${mark}-up`, up],
      ]),
    ),
    batchObject(file, "blob", bytes(mark)),
    batchObject(link, "blob", bytes(`${mark}/${mark}-up`)),
    batchObject(up, "blob", bytes(`../${mark}/${mark}.ts`)),
  );
  const marks = [mark, head, root, sub, file, link, up];
  const places = await placesOf(marks, async () => {
    const objects = await parseObjectBatch(batch, "sha1", pacer());
    const rows = await treeRows(objects, head, "sha1", DEFAULT_GIT_IMPORT_LIMITS, pacer());
    expect(await importedEntries(rows, objects, pacer())).toHaveLength(4);
  });
  expect(places).toEqual([]);
});

// Kills: an engine table or JSON.parse that is given a path or a link target of an inspection.
test("inspection rows reach no engine table", async () => {
  const mark = word();
  const rows = [
    { path: mark, type: "directory", mode: 0o755, mtimeNs: "1" },
    { path: `${mark}/file`, type: "file", size: 1, mode: 0o644, mtimeNs: "1", sha256: oid("a") },
    { path: `${mark}/link`, type: "symlink", mtimeNs: "1", link: mark },
  ].map((row) => ("sha256" in row ? { ...row, sha256: "a".repeat(64) } : row));
  const output = bytes(rows.map((row) => `${JSON.stringify(row)}\n`).join(""));
  const places = await placesOf([mark], async () => {
    expect(await parseInspectionRows(output, entry, pacer())).toHaveLength(3);
    expect(await parseInspectionRows(output, revalidationRow, pacer())).toHaveLength(3);
  });
  expect(places).toEqual([]);
});

const file = (path: string, text: string): ArchiveEntry => ({
  path,
  type: "file",
  size: text.length,
  mtime: "1",
  mode: 0o644,
  data: bytes(text),
  sparse: false,
});

function directory(path: string): ArchiveEntry {
  return { ...file(path, ""), type: "directory", mode: 0o755 };
}

async function framed(
  remove: string[],
  entries: readonly ArchiveEntry[],
  views: string[],
  sources?: ReadonlyMap<string, ContentSource>,
): Promise<Uint8Array> {
  const upload = await workspaceUpload(
    remove,
    entries,
    (): { entries: number; bytes: number } => ({ entries: 10, bytes: 1024 }),
    pacer(),
    sources === undefined ? undefined : { sources, placed: (): void => undefined },
  );
  const header = await batchHeader(upload, views, pacer());
  return concat(
    frameLength(header.length),
    header,
    ...entries.flatMap(({ path, data }) => [
      frameLength(Buffer.byteLength(path)),
      bytes(path),
      frameLength(data.byteLength),
      data,
    ]),
  );
}

// Kills: an engine table or JSON.parse that is given a path, a source or a view of a batch, in the
// node or in the helper.
test("a workspace batch reaches no engine table on its way to the helper", async () => {
  const mark = word();
  const sha256 = "a".repeat(64);
  const places = await placesOf([mark, sha256], async () => {
    const batch = await framed(
      [`${mark}/old`],
      [directory(mark), file(`${mark}/new`, mark)],
      [`packages/${mark}`],
      new KeyedMap([[`${mark}/new`, { file: `/store/${mark}`, sha256 }]]),
    );
    const read = await new WorkspaceInput(new Blob([batch]).stream()).readBatch();
    expect(read.install[1]).toMatchObject({ source: { file: `/store/${mark}`, sha256 } });
    expect(read.managedViews).toEqual([`packages/${mark}`]);
  });
  expect(places).toEqual([]);
});

// Kills: an engine table or JSON.parse that is given a member name, a patch name or a patch path of
// the client's manifest, in the helper or in the node.
test("dependency inputs reach no engine table", async () => {
  await withScratch("cell-untrusted-", async (scratch) => {
    const mark = word();
    const member = `packages/${mark}`;
    const patch = `patches/${mark}.patch`;
    await mkdir(join(scratch, "workspace", member), { recursive: true });
    await mkdir(join(scratch, "workspace/patches"));
    await writeFile(join(scratch, "workspace", member, "package.json"), "{}");
    await writeFile(join(scratch, "workspace", patch), mark);
    const manifest = {
      name: mark,
      [mark]: mark,
      workspaces: { packages: [`packages/${mark}`], catalog: { [mark]: mark } },
      patchedDependencies: { [`${mark}@1.0.0`]: patch },
    };
    await writeFile(join(scratch, "workspace/package.json"), JSON.stringify(manifest));
    const places = await placesOf([mark], async () => {
      const fs = portableWorkspaceFilesystem();
      const frames = await collectDependencyInputs(fs, join(scratch, "workspace"));
      const inputs = await decodeDependencyInputs(frames, () => undefined);
      expect(inputs.members.map(({ path }) => path)).toEqual([member]);
      expect(inputs.patches.map(({ path }) => path)).toEqual([patch]);
    });
    expect(places).toEqual([]);
  });
});

// Kills: an engine table or JSON.parse that is given a member, an input or a directory above one
// while a prepared tree is published.
test("a dependency tree reaches no engine table when it is published", async () => {
  await withScratch("cell-untrusted-", async (scratch) => {
    const mark = word();
    const tree = join(scratch, "staging/fill/tree");
    const [member, patches] = [`${mark}/member`, `${mark}-patches`];
    await mkdir(join(tree, member), { recursive: true });
    await mkdir(join(tree, patches, "deep"), { recursive: true });
    for (const path of ["staging/fill/cache", "entries", "trash"]) await mkdir(join(scratch, path));
    const inputs = [`${member}/package.json`, `${patches}/deep/a.patch`];
    for (const input of inputs) await writeFile(join(tree, input), mark);
    const owner = { uid: getuid?.() ?? 0, gid: getgid?.() ?? 0 };
    try {
      const places = await placesOf([mark], async () => {
        const { inodes } = await publishDependencyTree(
          portableDependencyFilesystem(),
          ...([join(scratch, "staging/fill"), join(scratch, "entries/namespace")] as const),
          ...(["0".repeat(64), join(scratch, "trash")] as const),
          { inputs, members: [member] },
          owner,
          () => undefined,
        );
        expect(inodes).toBe(3);
      });
      expect(places).toEqual([]);
    } finally {
      // The helper enters the directories it reads, and makes the tree read-only.
      chdir(import.meta.dir);
      await relax(scratch);
    }
  });
});

/** Runs the watched helper and gives the kinds it was seen to report itself, and its places. */
async function helper(
  action: "publish" | "inspect",
  workspace: string,
  mark: string,
  input: Uint8Array,
): Promise<{ controls: string[]; places: string[] }> {
  await writeFile(join(dirname(workspace), "mark"), mark);
  await writeFile(join(dirname(workspace), "places"), "");
  const child = Bun.spawn({
    cmd: [
      Bun.which("bun") ?? "bun",
      join(import.meta.dir, "untrusted-marks-child.ts"),
      action,
      workspace,
      "0".repeat(64),
    ],
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });
  void child.stdin.write(input);
  if (action === "inspect") await child.stdin.end();
  else {
    await child.stdin.flush();
    const reader = child.stdout.getReader();
    await reader.read();
    void child.stdin.write(Uint8Array.of(publicationPermitByte));
    await child.stdin.flush();
  }
  const [code, error] = await Promise.all([child.exited, new Response(child.stderr).text()]);
  expect({ code, error }).toEqual({ code: 0, error: "" });
  const lines = (await readFile(join(dirname(workspace), "places"), "utf8")).split("\n");
  return {
    controls: lines.slice(0, 4).map((line) => line.split(" ", 1)[0] ?? ""),
    places: own(lines.slice(4)),
  };
}

// Kills: an engine table or JSON.parse in the helper process that is given a path it installs,
// removes or inspects, or a directory above one.
test("a workspace apply and an inspection reach no engine table in the helper", async () => {
  await withScratch("cell-untrusted-", async (scratch) => {
    const mark = word();
    const workspace = join(scratch, "root/workspace");
    await mkdir(join(workspace, `${mark}-old`), { recursive: true });
    await writeFile(join(workspace, `${mark}-old`, mark), "");
    const batch = await framed(
      [`${mark}-old/${mark}`],
      [directory(mark), file(`${mark}/new`, mark)],
      [`packages/${mark}`],
    );
    const controls = ["Map", "Set", "fromEntries", "parse"];
    expect(await helper("publish", workspace, mark, batch)).toEqual({ controls, places: [] });
    expect(await readFile(join(workspace, mark, "new"), "utf8")).toBe(mark);
    const wanted = await encodeWantedFiles([{ path: `${mark}/new`, size: mark.length }], pacer());
    expect(await helper("inspect", workspace, mark, wanted)).toEqual({ controls, places: [] });
  });
});
