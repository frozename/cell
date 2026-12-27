import { expect, test } from "bun:test";
import { closeSync, openSync } from "node:fs";
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chdir, cwd, getgid, getuid } from "node:process";

import { publishDependencyTree, verifyDependencyTree } from "#linux-dependency-tree";
import type { WorkspaceFilesystem } from "#linux-workspace-fs";

import { relax, writeModules } from "./dependency-fixtures.js";
import { portableDependencyFilesystem } from "./dependency-helper-fixture.js";

const key = "a".repeat(64);
const mebibyte = 1024 * 1024;

interface Bounds {
  readonly pathBytes: number;
  readonly manifestBytes: number;
}

interface Cache {
  readonly staging: string;
  readonly entry: string;
  readonly publish: (options?: {
    readonly bounds?: Bounds;
    readonly bytes?: number;
    readonly fs?: WorkspaceFilesystem;
  }) => ReturnType<typeof publishDependencyTree>;
  readonly verify: (bounds?: Bounds) => Promise<boolean>;
}

/** Runs the helper's publish and verification in process, over a cache of its own. */
async function withCache(body: (cache: Cache) => Promise<void>): Promise<void> {
  const uid = getuid?.();
  const gid = getgid?.();
  if (uid === undefined || gid === undefined) throw new Error("missing test identity");
  const owner = { uid, gid };
  const before = cwd();
  const root = await realpath(await mkdtemp(join(tmpdir(), "cell-tree-bounds-")));
  const staging = join(root, "staging", "fill");
  const namespace = join(root, "entries", "namespace");
  const trash = join(root, "trash");
  try {
    await mkdir(join(staging, "tree"), { recursive: true });
    await mkdir(join(staging, "cache"));
    await mkdir(join(root, "entries"));
    await mkdir(trash);
    await body({
      staging,
      entry: join(namespace, key),
      publish: ({ bounds, bytes, fs = portableDependencyFilesystem() } = {}) =>
        publishDependencyTree(
          fs,
          staging,
          namespace,
          key,
          trash,
          {
            inputs: [],
            members: [],
            limits: bytes === undefined ? {} : { bytes },
            ...(bounds === undefined ? {} : { bounds }),
          },
          owner,
          () => undefined,
        ),
      verify: (bounds) =>
        verifyDependencyTree(portableDependencyFilesystem(), join(namespace, key), owner, bounds),
    });
  } finally {
    // The helper enters the directories it reads.
    chdir(before);
    await relax(root);
    await rm(root, { recursive: true, force: true });
  }
}

async function refusal(work: Promise<unknown>): Promise<string> {
  return await work.then(
    () => "accepted",
    (error: unknown) => (error instanceof Error ? error.constructor.name : "unknown"),
  );
}

/** Files, a link and names that JSON escapes or UTF-8 widens. */
async function writeMixedModules(staging: string): Promise<void> {
  await writeModules(staging);
  const modules = join(staging, "tree", "node_modules");
  await writeFile(join(modules, 'quoted"\u0001é'), "");
  await symlink("pkg/index.js", join(modules, "link"));
}

const mixedPaths = [
  "node_modules",
  "node_modules/pkg",
  "node_modules/pkg/index.js",
  'node_modules/quoted"\u0001é',
  "node_modules/link",
];
const mixedPathBytes = mixedPaths.reduce((total, path) => total + Buffer.byteLength(path), 0);
const unbounded = Number.MAX_SAFE_INTEGER;

async function mixedManifestBytes(): Promise<number> {
  let size = 0;
  await withCache(async ({ staging, entry, publish }) => {
    await writeMixedModules(staging);
    await publish();
    size = (await readFile(join(entry, "manifest.json"))).byteLength;
  });
  return size;
}

// Kills: an unbounded or off-by-one total path or manifest size, a manifest charge that differs from the serialized bytes, or an over-limit tree reported as invalid.
test("a tree is published at its exact path and manifest bounds and refused one byte over", async () => {
  const manifestBytes = await mixedManifestBytes();
  for (const [bounds, outcome] of [
    [{ pathBytes: mixedPathBytes, manifestBytes }, "accepted"],
    [{ pathBytes: mixedPathBytes - 1, manifestBytes: unbounded }, "DependencyTreeQuota"],
    [{ pathBytes: unbounded, manifestBytes: manifestBytes - 1 }, "DependencyTreeQuota"],
  ] as const) {
    await withCache(async ({ staging, publish }) => {
      await writeMixedModules(staging);
      expect(await refusal(publish({ bounds }))).toBe(outcome);
    });
  }
});

// Kills: full verification that walks past the publish bounds, or reports the breach as an unavailable check instead of an entry to replace.
test("full verification holds a published tree to the same bounds", async () => {
  await withCache(async ({ staging, entry, publish, verify }) => {
    await writeMixedModules(staging);
    await publish();
    const manifestBytes = (await readFile(join(entry, "manifest.json"))).byteLength;
    expect(await verify()).toBe(true);
    expect(await verify({ pathBytes: mixedPathBytes, manifestBytes })).toBe(true);
    expect(await refusal(verify({ pathBytes: mixedPathBytes - 1, manifestBytes: unbounded }))).toBe(
      "InvalidDependencyTree",
    );
    expect(await refusal(verify({ pathBytes: unbounded, manifestBytes: manifestBytes - 1 }))).toBe(
      "InvalidDependencyTree",
    );
  });
});

// Kills: a byte cap that covers file contents alone, so a tree of empty files has no size.
test("a byte cap covers the manifest of a tree of empty files", async () => {
  const fill = async (staging: string): Promise<void> => {
    const modules = join(staging, "tree", "node_modules");
    await mkdir(modules);
    for (let index = 0; index < 20; index += 1) await writeFile(join(modules, String(index)), "");
  };
  let manifest = 0;
  await withCache(async ({ staging, entry, publish }) => {
    await fill(staging);
    expect(await publish()).toMatchObject({ bytes: 0, inodes: 21 });
    manifest = (await readFile(join(entry, "manifest.json"))).byteLength;
  });
  for (const [bytes, outcome] of [
    [manifest, "accepted"],
    [manifest - 1, "DependencyTreeQuota"],
  ] as const) {
    await withCache(async ({ staging, publish }) => {
      await fill(staging);
      expect(await refusal(publish({ bytes }))).toBe(outcome);
    });
  }
});

// Kills: verification that ignores the recorded usage, or that refuses an entry published without one.
test("full verification checks recorded usage and accepts an entry without it", async () => {
  await withCache(async ({ staging, entry, publish, verify }) => {
    await writeModules(staging);
    const { bytes, inodes } = await publish();
    const usage = join(entry, "usage.json");
    const manifest = (await readFile(join(entry, "manifest.json"))).byteLength;
    expect(JSON.parse(await readFile(usage, "utf8"))).toEqual({ bytes: bytes + manifest, inodes });
    await chmod(usage, 0o600);
    await writeFile(usage, `{"bytes":0,"inodes":0}\n`);
    await chmod(usage, 0o444);
    expect(await refusal(verify())).toBe("InvalidDependencyTree");
    await chmod(entry, 0o755);
    await rm(usage);
    await chmod(entry, 0o555);
    expect(await verify()).toBe(true);
  });
});

/**
 * Presents one directory as a chain of `depth` directories with 250-character names whose last
 * one lists `files` empty files, so a tree of long paths costs no entries on disk.
 */
function longPaths(
  modules: string,
  name: string,
  depth: number,
  files: number,
): { readonly fs: WorkspaceFilesystem; readonly close: () => void } {
  const fs = portableDependencyFilesystem();
  const parent = openSync(modules, "r");
  const openEntry = fs.openEntry.bind(fs);
  const childDirectory = fs.childDirectory.bind(fs);
  const openSourceDirectory = fs.openSourceDirectory.bind(fs);
  let entered = 0;
  fs.openEntry = (fd, child): number => openEntry(child === name ? parent : fd, child);
  fs.childDirectory = (fd, child): number | undefined => {
    if (child !== name) return childDirectory(fd, child);
    entered += 1;
    return childDirectory(parent, child);
  };
  fs.openSourceDirectory = async (fd): ReturnType<WorkspaceFilesystem["openSourceDirectory"]> => {
    if (entered === 0) return await openSourceDirectory(fd);
    const child = Buffer.from(entered < depth ? name : "f");
    let left = entered < depth ? 1 : files;
    return {
      read: (): Promise<Buffer | null> => Promise.resolve(left-- > 0 ? child : null),
      close: (): Promise<void> => Promise.resolve(),
    };
  };
  return {
    fs,
    close: (): void => {
      closeSync(parent);
    },
  };
}

// Kills: leaving either bound out of the helper's defaults, or setting it below a tree of half its size.
test.each([
  ["128 MiB of paths", "a", 1, 128 * mebibyte],
  // Each control character takes six bytes in the manifest.
  ["a 256 MiB manifest", "\u0001", 6, 256 * mebibyte],
])(
  "the default bounds stop a tree over %s",
  async (_, character, width, bound) => {
    const depth = 100;
    const name = character.repeat(250);
    const files = Math.ceil(bound / (depth * (250 * width + 1)));
    for (const [count, outcome] of [
      [files, "DependencyTreeQuota"],
      [Math.floor(files / 2), "accepted"],
    ] as const) {
      await withCache(async ({ staging, publish }) => {
        const modules = join(staging, "tree", "node_modules");
        await mkdir(join(modules, name), { recursive: true });
        await writeFile(join(modules, name, "f"), "");
        const { fs, close } = longPaths(modules, name, depth, count);
        try {
          expect(await refusal(publish({ fs }))).toBe(outcome);
        } finally {
          close();
        }
      });
    }
  },
  60_000,
);
