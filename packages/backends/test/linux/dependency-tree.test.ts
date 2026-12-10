import { expect, test } from "bun:test";
import { chmod, lstat, mkdir, readdir, readFile, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";

import {
  dependencyHarness,
  encoder,
  entry,
  inputs,
  openLease,
  relax,
  signal,
  tuple,
  writeModules,
} from "./dependency-fixtures.js";
import { cleanup } from "./harness.js";

async function addUnsafePath(tree: string, kind: string): Promise<void> {
  const bad = join(tree, "node_modules", kind === "setuid" ? "fixture-setuid" : "unsafe");
  switch (kind) {
    case "fifo": {
      const child = Bun.spawn({ cmd: ["mkfifo", bad], stdout: "ignore" });
      if ((await child.exited) !== 0) throw new Error("could not make FIFO");
      break;
    }
    case "setuid":
      await writeFile(bad, "");
      await chmod(bad, 0o4755);
      break;
    case "absolute":
      await symlink("/outside", bad);
      break;
    case "escaping":
      await symlink("../../outside", bad);
      break;
    default:
      await writeFile(join(tree, "unexpected"), "");
  }
}

// Kills: publishing special files, setuid content, unsafe symlinks or non-dependency paths.
test.each(["fifo", "setuid", "absolute", "escaping", "unexpected"])(
  "rejects %s in the fetched tree",
  async (kind) => {
    const state = await dependencyHarness({
      dependencyOptions: {
        dependencyFetcher: async ({ staging }) => {
          await writeModules(staging);
          await addUnsafePath(join(staging, "tree"), kind);
          return { ok: true };
        },
      },
    });
    try {
      const { dependencies } = await openLease(state);
      await dependencies.suspend();
      expect(await dependencies.fill(tuple, inputs, signal)).toMatchObject({
        ok: false,
        reason: "build_failed",
      });
      expect(await readdir(join(state.root, "dependency-cache", "staging"))).toEqual([]);
      expect(await readdir(join(state.root, "dependency-cache", "entries"))).toEqual([]);
    } finally {
      await relax(join(state.root, "dependency-cache"));
      await cleanup(state.root);
    }
  },
);

// Kills: nondeterministic manifests, publishing staged inputs or wedging on an orphaned entry.
test("publication normalizes modes and replaces an orphan without changing manifest bytes", async () => {
  let reverse = false;
  const state = await dependencyHarness({
    dependencyOptions: {
      dependencyFetcher: async ({ staging }) => {
        const modules = join(staging, "tree", "node_modules");
        await mkdir(modules);
        await writeFile(join(staging, "cache", "temporary"), "not published");
        for (const name of reverse ? ["tool", "plain"] : ["plain", "tool"]) {
          await writeFile(join(modules, name), name, { mode: name === "tool" ? 0o700 : 0o600 });
        }
        return { ok: true };
      },
    },
  });
  const patched = {
    ...inputs,
    patches: [
      { key: "pkg@1.0.0", path: "patches/nested/pkg.patch", bytes: encoder.encode("patch") },
    ],
  };
  try {
    const { dependencies } = await openLease(state);
    await dependencies.suspend();
    const first = await dependencies.fill(tuple, patched, signal);
    expect(first).toMatchObject({ ok: true, inodes: 3, bytes: 9 });
    const root = entry(state.root);
    const manifest = await readFile(join(root, "manifest.json"));
    expect((await readdir(root)).sort()).toEqual(["manifest.json", "tree"]);
    expect(await readdir(join(root, "tree"))).toEqual(["node_modules"]);
    const paths = [
      "",
      "manifest.json",
      "tree",
      "tree/node_modules",
      "tree/node_modules/plain",
      "tree/node_modules/tool",
    ];
    expect(
      await Promise.all(paths.map(async (path) => (await lstat(join(root, path))).mode & 0o7777)),
    ).toEqual([0o555, 0o444, 0o555, 0o555, 0o444, 0o555]);
    reverse = true;
    expect(await dependencies.fill(tuple, patched, signal)).toEqual(first);
    expect(await readFile(join(root, "manifest.json"))).toEqual(manifest);
    expect(await readdir(join(state.root, "dependency-cache", "trash"))).toHaveLength(1);
  } finally {
    await relax(join(state.root, "dependency-cache"));
    await cleanup(state.root);
  }
});
