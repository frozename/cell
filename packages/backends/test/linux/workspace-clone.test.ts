import type {
  ArchiveEntry,
  IsolationLeaseOptions,
  SuppliedContent,
  WorkspaceApplier,
} from "@cell/executor";

import { readEnv, SyncQuota, SyncUnavailable, WorkPacer } from "@cell/executor";
import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import {
  copyFile,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import {
  batchExit,
  batchHeader,
  frameLength,
  maxHeaderBytes,
  parseBatch,
  publicationPermitByte,
  workspaceUpload,
} from "#linux-workspace-protocol";

import { cleanup, failure, harness, limits } from "./harness.js";

interface Fixture {
  readonly root: string;
  readonly parent: string;
  readonly workspace: string;
  readonly applier: WorkspaceApplier;
}

/** A lease whose applier runs the real helper; `scenario` selects a staged clone behaviour. */
async function fixture(scenario?: string): Promise<Fixture> {
  const state = await harness({
    workspaceSync: true,
    delaySeconds: 1,
    ...(scenario === undefined ? {} : { workspaceHelperScript: scenario }),
  });
  const parent = join(state.root, "workspaces");
  const workspace = join(parent, "sync");
  try {
    await mkdir(workspace);
    await mkdir(join(state.root, "store"));
    const options = {
      kind: "terminal",
      leaseId: "sync",
      limits: { ...limits, timeoutS: 5 },
      workspaceRoot: workspace,
    } satisfies IsolationLeaseOptions;
    const unit = await state.backend.createLease(options);
    if (unit.workspaceApplier === undefined)
      throw new Error("Linux lease did not expose a workspace applier");
    return { root: state.root, parent, workspace, applier: unit.workspaceApplier };
  } catch (error) {
    await cleanup(state.root);
    throw error;
  }
}

const select = (scenario: string): string => `set -- "$@" ${scenario}`;

function sha(contents: string): string {
  return createHash("sha256").update(contents).digest("hex");
}

function file(path: string, contents: string): ArchiveEntry {
  const data = new TextEncoder().encode(contents);
  return {
    path,
    data,
    size: data.length,
    mode: 0o640,
    sparse: false,
    type: "file",
    mtime: "10.123",
  };
}

/** A file as the content store keeps one: private, named by its digest, outside the workspace. */
async function stored(root: string, contents: string): Promise<string> {
  const path = join(root, "store", sha(contents));
  await writeFile(path, contents, { mode: 0o600 });
  return path;
}

/** An offer of store files by entry path, and what the applier reported back. */
function offer(sources: Record<string, { file: string; contents: string }>): {
  supplied: SuppliedContent;
  reported: number[];
} {
  const reported: number[] = [];
  return {
    reported,
    supplied: {
      sources: new Map(
        Object.entries(sources).map(([path, { file: stored, contents }]) => [
          path,
          { file: stored, sha256: sha(contents) },
        ]),
      ),
      placed(reflinked): void {
        reported.push(reflinked);
      },
    },
  };
}

async function facts(path: string): Promise<(number | string)[]> {
  const info = await lstat(path);
  return [await readFile(path, "utf8"), info.mode & 0o7777, info.uid, info.gid, info.mtimeMs];
}

/** Whether this filesystem shares extents: what it answers a forced clone of the file with. */
async function sharesExtents(source: string): Promise<boolean> {
  const flags = constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE_FORCE;
  try {
    await copyFile(source, `${source}.probe`, flags);
    return true;
  } catch {
    return false;
  }
}

// The Linux CI job runs this file with its temporary directory on the quota slots' loopback XFS,
// made with reflink=1, and names that directory here: there a clone must succeed. Unset, the
// probe decides what to expect, so a host whose filesystem cannot clone expects a copy.
const reflinkRoot = readEnv("CELL_REFLINK_ROOT");

/** How many files the real helper must report as cloned when one is offered under `root`. */
async function expectedClones(root: string, source: string): Promise<number> {
  const probed = await sharesExtents(source);
  if (reflinkRoot === undefined) return probed ? 1 : 0;
  // Named but missing, not where this test runs, or unable to clone: the proof was not made.
  const inside = (await realpath(root)).startsWith(`${await realpath(reflinkRoot)}/`);
  expect({ inside, probed }).toEqual({ inside: true, probed: true });
  return 1;
}

// Kills: placing a supplied file by hard link, so a write in the workspace changes the stored
// blob; leaving a file placed from the store with the store's mode, owner or mtime instead of the
// entry's; or never cloning, or counting a copy as a clone. Runs the real clone: the file must be
// counted as shared exactly where this filesystem shares extents, and as copied elsewhere; on the
// reflink filesystem CI names, it must be shared.
test("a file placed from the store matches a written one and shares nothing writable with the store", async () => {
  const state = await fixture();
  try {
    const source = await stored(state.root, "shared bytes");
    const { supplied, reported } = offer({ placed: { file: source, contents: "shared bytes" } });
    const shared = await expectedClones(state.root, source);
    await state.applier.installEntries(
      [file("placed", "shared bytes"), file("written", "shared bytes")],
      undefined,
      supplied,
    );
    const placed = join(state.workspace, "placed");
    expect(await facts(placed)).toEqual(await facts(join(state.workspace, "written")));
    expect(await facts(placed)).toEqual(["shared bytes", 0o640, ...(await owner(state)), 10_123]);
    const [inWorkspace, inStore] = await Promise.all([lstat(placed), lstat(source)]);
    expect(inWorkspace.ino).not.toBe(inStore.ino);
    expect([inWorkspace.nlink, inStore.nlink]).toEqual([1, 1]);
    await writeFile(placed, "changed in the workspace");
    expect(await readFile(source, "utf8")).toBe("shared bytes");
    expect((await lstat(source)).mode & 0o7777).toBe(0o600);
    expect(reported).toEqual([shared]);
    expect(await readdir(join(state.parent, ".stage"))).toEqual([]);
  } finally {
    await cleanup(state.root);
  }
});

async function owner(state: Fixture): Promise<number[]> {
  const { uid, gid } = await lstat(state.workspace);
  return [uid, gid];
}

// Kills: counting a file whose extents were shared as a copy, or publishing it without the entry's
// mode and mtime. The scenario stands in for a filesystem that shares extents, so this path runs
// on a host whose filesystem does not.
test("files staged by a successful clone are reported and carry the planned mode and mtime", async () => {
  const state = await fixture(select("clone-copies"));
  try {
    const one = await stored(state.root, "first");
    const two = await stored(state.root, "second");
    const { supplied, reported } = offer({
      "dir/one": { file: one, contents: "first" },
      two: { file: two, contents: "second" },
    });
    await state.applier.installEntries(
      [
        { ...file("dir", ""), type: "directory", mode: 0o750 },
        file("dir/one", "first"),
        file("two", "second"),
        file("written", "third"),
      ],
      undefined,
      supplied,
    );
    expect(reported).toEqual([2]);
    const ownerIds = await owner(state);
    expect(await facts(join(state.workspace, "dir/one"))).toEqual([
      "first",
      0o640,
      ...ownerIds,
      10_123,
    ]);
    expect(await facts(join(state.workspace, "two"))).toEqual([
      "second",
      0o640,
      ...ownerIds,
      10_123,
    ]);
    expect(await readFile(join(state.workspace, "written"), "utf8")).toBe("third");
    expect(await readdir(join(state.parent, ".stage"))).toEqual([]);
  } finally {
    await cleanup(state.root);
  }
});

// Kills: failing the batch on a filesystem that cannot share extents instead of writing the
// verified bytes of every refused file, or trying a clone again for every file of a batch once two
// different files were refused.
test("a filesystem that cannot share extents gets the bytes, after two refused clones a batch", async () => {
  const state = await fixture(select("clone-unsupported"));
  try {
    const names = ["one", "two", "three"];
    const sources = await Promise.all(names.map((name) => stored(state.root, name)));
    const { supplied, reported } = offer(
      Object.fromEntries(
        names.map((name, index) => [name, { file: sources[index] ?? "", contents: name }]),
      ),
    );
    await state.applier.installEntries(
      names.map((name) => file(name, name)),
      undefined,
      supplied,
    );
    expect(reported).toEqual([0]);
    const ownerIds = await owner(state);
    for (const name of names)
      expect(await facts(join(state.workspace, name))).toEqual([name, 0o640, ...ownerIds, 10_123]);
    expect((await readFile(join(state.parent, "clone-attempts"), "utf8")).trim()).toBe(
      sources.slice(0, 2).join("\n"),
    );
  } finally {
    await cleanup(state.root);
  }
});

// Kills: publishing a clone without checking it against the planned digest, accepting a hard
// link to the store's file as a clone, or failing the batch when the staged file cannot be
// checked at all (its stat or its read fails). Each staged file is discarded for the verified bytes.
test.each([
  "clone-rewritten",
  "clone-linked",
  "clone-failed",
  "clone-unstatable",
  "clone-unreadable",
])("a %s stage is discarded and the verified bytes are written instead", async (scenario) => {
  const state = await fixture(select(scenario));
  try {
    const one = await stored(state.root, "first");
    const two = await stored(state.root, "second");
    const { supplied, reported } = offer({
      one: { file: one, contents: "first" },
      two: { file: two, contents: "second" },
    });
    await state.applier.installEntries(
      [file("one", "first"), file("two", "second")],
      undefined,
      supplied,
    );
    expect(reported).toEqual([0]);
    expect(await facts(join(state.workspace, "one"))).toEqual([
      "first",
      0o640,
      ...(await owner(state)),
      10_123,
    ]);
    const [inWorkspace, inStore] = await Promise.all([
      lstat(join(state.workspace, "one")),
      lstat(one),
    ]);
    expect(inWorkspace.ino).not.toBe(inStore.ino);
    expect([inWorkspace.nlink, inStore.nlink]).toEqual([1, 1]);
    expect(await readFile(one, "utf8")).toBe("first");
    // A failure that says nothing about the filesystem leaves the next file its own attempt.
    expect((await readFile(join(state.parent, "clone-attempts"), "utf8")).trim()).toBe(
      `${one}\n${two}`,
    );
    expect(await readdir(join(state.parent, ".stage"))).toEqual([]);
  } finally {
    await cleanup(state.root);
  }
});

// Kills: cloning through a symlink swapped in for the store's file, or opening a FIFO there, which
// blocks the helper until a writer appears. Only a regular file is ever cloned; anything else, or
// nothing, gets the verified bytes.
test("a store file that is not a regular file is never cloned or followed", async () => {
  const state = await fixture();
  try {
    const real = await stored(state.root, "first");
    const link = join(state.root, "store", "link");
    await symlink(real, link);
    const fifo = join(state.root, "store", "fifo");
    expect(await Bun.spawn({ cmd: ["mkfifo", fifo], stdout: "ignore" }).exited).toBe(0);
    const directory = join(state.root, "store", "directory");
    await mkdir(directory);
    const { supplied, reported } = offer({
      directory: { file: directory, contents: "first" },
      fifo: { file: fifo, contents: "first" },
      link: { file: link, contents: "first" },
      missing: { file: join(state.root, "store", "missing"), contents: "first" },
    });
    // The link goes first and alone: it names a file with the planned bytes, so only the check
    // of the source itself keeps it from being cloned, and no earlier refusal ends the attempts.
    await state.applier.installEntries([file("link", "first")], undefined, supplied);
    await state.applier.installEntries(
      ["directory", "fifo", "link", "missing"].map((path) => file(path, "first")),
      undefined,
      supplied,
    );
    expect(reported).toEqual([0, 0]);
    for (const path of ["directory", "fifo", "link", "missing"]) {
      const placed = await lstat(join(state.workspace, path));
      expect([
        placed.isFile(),
        placed.nlink,
        await readFile(join(state.workspace, path), "utf8"),
      ]).toEqual([true, 1, "first"]);
    }
  } finally {
    await cleanup(state.root);
  }
});

// Kills: naming a store file for an entry the offer does not cover or that is not a file, or
// handing the helper a source it would refuse, which would fail a batch the bytes can serve.
test("only offered files with a well-formed source carry one to the helper", async () => {
  const state = await fixture(select("record-header"));
  try {
    const source = await stored(state.root, "first");
    const offered = offer({
      bad: { file: source, contents: "first" },
      dir: { file: source, contents: "first" },
      one: { file: source, contents: "first" },
      relative: { file: "store/relative", contents: "first" },
      unnormalized: { file: `${dirname(source)}/../store/x`, contents: "first" },
    });
    const sources = new Map(offered.supplied.sources);
    sources.set("bad", { file: source, sha256: "A".repeat(64) });
    await state.applier.installEntries(
      [
        file("bad", "first"),
        { ...file("dir", ""), type: "directory", mode: 0o750 },
        file("one", "first"),
        file("other", "first"),
        file("relative", "first"),
        file("unnormalized", "first"),
      ],
      undefined,
      { ...offered.supplied, sources },
    );
    const frame = await readFile(join(state.parent, "helper-stdin"));
    const header = JSON.parse(frame.subarray(4, 4 + frame.readUInt32BE(0)).toString("utf8")) as {
      install: { path: string; source?: unknown }[];
    };
    expect(header.install.map(({ path, source: named }) => [path, named])).toEqual([
      ["bad", undefined],
      ["dir", undefined],
      ["one", { file: source, sha256: sha("first") }],
      ["other", undefined],
      ["relative", undefined],
      ["unnormalized", undefined],
    ]);
    expect(offered.reported).toHaveLength(1);
  } finally {
    await cleanup(state.root);
  }
});

const unpaced = (): WorkPacer => new WorkPacer(() => undefined);

/** Which entries of a header, read as the helper reads it, carry a source. */
function carried(frame: Uint8Array): boolean[] {
  const header: unknown = JSON.parse(new TextDecoder().decode(frame));
  return parseBatch(header).install.map(
    (entry) => entry.type === "file" && entry.source !== undefined,
  );
}

// Kills: refusing a batch as over quota for the store paths its header carries when the same
// batch fits without them, sending a header past the cap, or leaving out a source that fits.
test("sources are carried only while the batch header stays within its cap", async () => {
  const entries = ["a", "b", "c", "d"].map((path) => file(path, "first"));
  const remaining = (): { entries: number; bytes: number } => ({ entries: 8, bytes: 64 });
  const source = { file: `/store/${sha("first")}`, sha256: sha("first") };
  const { supplied } = offer({});
  const sources = new Map(entries.map(({ path }) => [path, source]));
  const offered = await workspaceUpload([], entries, remaining, unpaced(), {
    ...supplied,
    sources,
  });
  const bare = await workspaceUpload([], entries, remaining, unpaced());
  const plain = await batchHeader(bare, [], unpaced());
  const whole = await batchHeader(offered, [], unpaced());
  const each = (whole.length - plain.length) / entries.length;
  expect(carried(whole)).toEqual([true, true, true, true]);
  const two = await batchHeader(offered, [], unpaced(), plain.length + 2 * each);
  expect([two.length, carried(two)]).toEqual([plain.length + 2 * each, [true, true, false, false]]);
  expect(carried(await batchHeader(offered, [], unpaced(), plain.length + 2 * each - 1))).toEqual([
    true,
    false,
    false,
    false,
  ]);
  // With room for none, the header is byte for byte the one the batch has without an offer.
  expect(await batchHeader(offered, [], unpaced(), plain.length)).toEqual(plain);
  // A batch too large without sources is refused the same with them.
  for (const batch of [offered, bare])
    expect(await failure(batchHeader(batch, [], unpaced(), plain.length - 1))).toBeInstanceOf(
      SyncQuota,
    );
});

// Kills: applying the header cap to what the offer adds, so that turning the option on fails a
// sync as over quota that succeeds with it off. The store paths here are longer than the cap
// allows together, and the entries are few and small enough to fit many times over without them.
test(
  "a batch whose store paths outgrow the header cap is applied, its files copied",
  async () => {
    const state = await fixture();
    try {
      const count = Math.ceil(maxHeaderBytes / 4000) + 8;
      const deep = `/${Array.from({ length: 20 }, () => "s".repeat(200)).join("/")}`;
      const entries = Array.from({ length: count }, (_, n) =>
        file(`f${String(n).padStart(5, "0")}`, "first"),
      );
      const { supplied, reported } = offer({});
      const sources = new Map(
        entries.map(({ path }) => [path, { file: `${deep}/${path}`, sha256: sha("first") }]),
      );
      await state.applier.installEntries(entries, undefined, { ...supplied, sources });
      expect(reported).toEqual([0]);
      expect((await readdir(state.workspace)).sort()).toEqual(entries.map(({ path }) => path));
      expect(await readFile(join(state.workspace, "f00000"), "utf8")).toBe("first");
    } finally {
      await cleanup(state.root);
    }
  },
  { timeout: 120_000 },
);

function batchFrame(header: unknown, ...rest: Uint8Array[]): Uint8Array {
  const text = Buffer.from(JSON.stringify(header));
  return Buffer.concat([frameLength(text.length), text, ...rest]);
}

/**
 * Runs the helper on a raw frame; resolves its exit code and what it wrote to stdout. Its input
 * stays open until it exits: the end of the input after the permit is a cancellation.
 */
async function rawWorker(
  workspace: string,
  frame: Uint8Array,
  scenario: string,
): Promise<{ code: number; stdout: number[] }> {
  const bun = Bun.argv[0];
  if (bun === undefined) throw new Error("missing Bun executable");
  const script = fileURLToPath(new URL("./workspace-helper-fixture.ts", import.meta.url));
  const child = Bun.spawn({
    cmd: [bun, "--no-env-file", script, "apply", workspace, "a".repeat(64), scenario],
    stdin: "pipe",
    env: {},
    stdout: "pipe",
    stderr: "ignore",
  });
  await child.stdin.write(frame);
  await child.stdin.flush();
  const stdout = [...new Uint8Array(await new Response(child.stdout).arrayBuffer())];
  const code = await child.exited;
  await child.stdin.end();
  return { code, stdout };
}

async function tempWorkspace(
  work: (parent: string, workspace: string) => Promise<void>,
): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "cell-workspace-clone-"));
  const parent = await realpath(root);
  const workspace = join(parent, "lease");
  try {
    await mkdir(workspace);
    await work(parent, workspace);
  } finally {
    await rm(root, { force: true, recursive: true });
  }
}

function sourced(source: unknown, type = "file"): Uint8Array {
  const size = type === "file" ? 5 : 0;
  return batchFrame(
    {
      remove: [],
      install: [{ path: "new", type, size, mode: 0o600, mtime: 1000, source }],
      bytes: size,
      managedViews: [],
    },
    frameLength(3),
    Buffer.from("new"),
    frameLength(size),
    Buffer.from("first").subarray(0, size),
    Uint8Array.of(publicationPermitByte),
  );
}

// Kills: trusting the node's check of a source at the helper boundary: a relative or unnormalized
// path, a digest that is not 64 lowercase hex characters, an unknown key, or a source on an entry
// that is not a file must be refused before anything is staged.
test("the helper refuses a malformed source and reports how a well-formed one was staged", async () => {
  await tempWorkspace(async (parent, workspace) => {
    const file = join(parent, "blob");
    await writeFile(file, "first", { mode: 0o600 });
    const sha256 = sha("first");
    for (const source of [
      { file: "blob", sha256 },
      { file: `${parent}/./blob`, sha256 },
      { file: `${file}\0`, sha256 },
      { file, sha256: sha256.toUpperCase() },
      { file, sha256: sha256.slice(1) },
      { file, sha256, extra: true },
      { file },
      file,
      null,
    ]) {
      expect((await rawWorker(workspace, sourced(source), "clone-copies")).code).toBe(
        batchExit.reject,
      );
    }
    expect((await rawWorker(workspace, sourced({ file, sha256 }, "directory"), "")).code).toBe(
      batchExit.reject,
    );
    expect(await readdir(workspace)).toEqual([]);
    // Readiness for a batch with sources: the byte 3, then the shared count as a 32-bit integer.
    expect(await rawWorker(workspace, sourced({ file, sha256 }), "clone-copies")).toEqual({
      code: 0,
      stdout: [3, 0, 0, 0, 1],
    });
    expect(await readFile(join(workspace, "new"), "utf8")).toBe("first");
    await rm(join(workspace, "new"));
    expect(await rawWorker(workspace, sourced({ file, sha256 }), "clone-unsupported")).toEqual({
      code: 0,
      stdout: [3, 0, 0, 0, 0],
    });
    expect(await readFile(join(workspace, "new"), "utf8")).toBe("first");
  });
});

// Kills: reading the helper's count only when it arrives in one piece, or telling the offer about
// clones before the helper has proved the batch applied.
test("the shared count is read across split writes and reported only for an applied batch", async () => {
  const split =
    "/usr/bin/printf '\\003\\000\\000'; /bin/sleep 0.2; /usr/bin/printf '\\000\\002'; exec /bin/sleep 0.2";
  const applied = await fixture(split);
  try {
    const source = await stored(applied.root, "first");
    const { supplied, reported } = offer({ one: { file: source, contents: "first" } });
    await applied.applier.installEntries([file("one", "first")], undefined, supplied);
    expect(reported).toEqual([2]);
  } finally {
    await cleanup(applied.root);
  }
  const failed = await fixture("/usr/bin/printf '\\003\\000\\000\\000\\001'; exit 23");
  try {
    const source = await stored(failed.root, "first");
    const { supplied, reported } = offer({ one: { file: source, contents: "first" } });
    expect(
      await failure(failed.applier.installEntries([file("one", "first")], undefined, supplied)),
    ).toBeInstanceOf(SyncUnavailable);
    expect(reported).toEqual([]);
  } finally {
    await cleanup(failed.root);
  }
});
