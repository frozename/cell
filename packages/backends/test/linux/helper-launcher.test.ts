import { SyncUnavailable } from "@cell/executor";
import { afterEach, beforeEach, expect, test } from "bun:test";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { createHelperLauncher, type HelperRuntime, runDependencyHelper } from "#linux-backend";

import { cleanup, failure, harness } from "./harness.js";
import { helperFs, stubRuntime } from "./helper-test-runtime.js";

let root = "";
let executable = "";
const bun = Bun.argv[0];
if (bun === undefined) throw new Error("test runtime unavailable");

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "cell-helper-launcher-")));
  executable = makeFile("host");
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function makeFile(name: string, mode = 0o755): string {
  const path = join(root, name);
  writeFileSync(path, "host");
  chmodSync(path, mode);
  return path;
}

function compiled(overrides: Partial<HelperRuntime> = {}): ReturnType<typeof createHelperLauncher> {
  return createHelperLauncher({ executable }, 2000, {
    ...stubRuntime(root, executable),
    ...overrides,
  });
}

function rejectsExecutable(path: string, reason: string): void {
  expect(() => createHelperLauncher({ executable: path }, 2000, stubRuntime(root, path))).toThrow(
    new Error(`helperEntry.executable ${reason}`),
  );
}

function rejectsSource(overrides: Partial<HelperRuntime>): void {
  expect(() =>
    createHelperLauncher(undefined, 2000, { ...stubRuntime(root, executable), ...overrides }),
  ).toThrow("compiled or bundled host: configure helperEntry");
}

// Kills: changing the source-mode argv or resolving one of the helpers from the wrong module.
test("source mode preserves both exact helper argv arrays", () => {
  const launcher = createHelperLauncher(undefined, 2000);
  expect(launcher.argv("dependency", "verify", [root, ""])).toEqual([
    "unshare",
    "--",
    bun,
    "--no-env-file",
    fileURLToPath(new URL("../../src/linux/dependency-helper.ts", import.meta.url)),
    "verify",
    root,
    "",
  ]);
  expect(launcher.argv("workspace", "pending", [root, "key"])).toEqual([
    "unshare",
    "--",
    bun,
    "--no-env-file",
    fileURLToPath(new URL("../../src/linux/workspace-helper.ts", import.meta.url)),
    "pending",
    root,
    "key",
  ]);
});

// Kills: altering the compiled prefix, token, protocol version, or kind.
test("compiled mode uses the exact self-dispatch argv", () => {
  expect(compiled().argv("dependency", "verify", [root, ""])).toEqual([
    "unshare",
    "--",
    executable,
    "__cell-helper",
    "1",
    "dependency",
    "verify",
    root,
    "",
  ]);
});

// Kills: changing bundled config isolation or the script and token ordering.
test("bundled mode uses the exact isolated Bun argv", () => {
  const script = makeFile("host.js", 0o644);
  const launcher = createHelperLauncher({ executable, script }, 2000, {
    ...stubRuntime(root, executable),
    main: script,
  });
  expect(launcher.argv("workspace", "pending", [root, "key"])).toEqual([
    "unshare",
    "--",
    executable,
    "--no-env-file",
    "--config=/dev/null",
    script,
    "__cell-helper",
    "1",
    "workspace",
    "pending",
    root,
    "key",
  ]);
});

// Kills: accepting a relative executable.
test("rejects a relative executable", () => {
  rejectsExecutable("host", "must be an absolute clean path");
});

// Kills: treating the compiled virtual filesystem as a host path.
test("rejects an executable in /$bunfs/", () => {
  rejectsExecutable("/$bunfs/x", "must be an absolute clean path");
});

// Kills: passing a NUL-bearing path to the filesystem.
test("rejects a NUL in the executable path", () => {
  rejectsExecutable(executable + "\0", "must be an absolute clean path");
});

// Kills: normalizing disallowed separators or path components before validation.
test("rejects colon, comma, dot, parent, and empty components", () => {
  for (const tail of ["a:b", "a,b", "./host", "../host", "/host", "host/"]) {
    rejectsExecutable(`${root}/${tail}`, "must be an absolute clean path");
  }
});

// Kills: treating a missing file as an acceptable executable.
test("rejects a missing executable", () => {
  rejectsExecutable(join(root, "absent"), "must be a regular file without symlinks");
});

// Kills: following a leaf symlink during validation.
test("rejects a symlink executable", () => {
  const link = join(root, "link");
  symlinkSync(executable, link);
  rejectsExecutable(link, "must be a regular file without symlinks");
});

// Kills: validating only the executable leaf and not the canonical parent.
test("rejects a symlinked parent", () => {
  const link = join(root, "link");
  symlinkSync(root, link);
  rejectsExecutable(join(link, "host"), "must be a regular file without symlinks");
});

// Kills: accepting group-write permission on the executable.
test("rejects a group-writable executable", () => {
  chmodSync(executable, 0o775);
  rejectsExecutable(executable, "has an unsafe owner or mode");
});

// Kills: accepting file owners other than root and the service.
test("rejects an executable with a foreign owner", () => {
  expect(() =>
    compiled({ fs: helperFs(root, (path) => (path === executable ? 3000 : 2000)) }),
  ).toThrow(new Error("helperEntry.executable has an unsafe owner or mode"));
});

// Kills: ignoring writable ancestors.
test("rejects a group-writable ancestor", () => {
  const parent = join(root, "parent");
  mkdirSync(parent);
  chmodSync(parent, 0o775);
  rejectsExecutable(makeFile("parent/host"), "has an unsafe ancestor directory");
});

// Kills: walking only the immediate parent, dropping the ancestor owner check, or skipping namespace search checks above the parent.
test.each([
  ["group-writable", 0o775, 2000, "has an unsafe ancestor directory"],
  ["foreign-owned", 0o755, 3000, "has an unsafe ancestor directory"],
  ["unsearchable", 0o750, 0, "is not reachable inside the user namespace"],
] as const)("rejects the %s grandparent", (_kind, mode, uid, reason) => {
  const grandparent = join(root, "grandparent");
  mkdirSync(join(grandparent, "parent"), { recursive: true, mode: 0o755 });
  const path = makeFile("grandparent/parent/host");
  chmodSync(grandparent, mode);
  const fs = helperFs(root, (candidate) => (candidate === grandparent ? uid : 2000));
  expect(() =>
    createHelperLauncher({ executable: path }, 2000, { ...stubRuntime(root, path), fs }),
  ).toThrow(new Error(`helperEntry.executable ${reason}`));
});

// Kills: allowing a sticky directory even when its write permissions are otherwise safe.
test("rejects a sticky ancestor", () => {
  const parent = join(root, "parent");
  mkdirSync(parent);
  chmodSync(parent, 0o1755);
  rejectsExecutable(makeFile("parent/host"), "has an unsafe ancestor directory");
});

// Kills: failing to validate the owner's namespace search permission on ancestors.
test("rejects an unsearchable ancestor", () => {
  chmodSync(root, 0o755);
  const fs = helperFs(root, (path) => (path === root ? 0 : 2000));
  expect(() =>
    compiled({
      fs: {
        ...fs,
        lstat: (path) => {
          const info = fs.lstat(path);
          return path === root ? { ...info, mode: 0o750 } : info;
        },
      },
    }),
  ).toThrow(new Error("helperEntry.executable is not reachable inside the user namespace"));
});

// Kills: accepting a non-executable service-owned file.
test("rejects an executable with no execute bit", () => {
  chmodSync(executable, 0o644);
  rejectsExecutable(executable, "is not reachable inside the user namespace");
});

// Kills: using the owner execute bit for an unmapped root-owned file.
test("rejects a root-owned 0700 executable", () => {
  chmodSync(executable, 0o700);
  expect(() =>
    compiled({ fs: helperFs(root, (path) => (path === executable ? 0 : 2000)) }),
  ).toThrow(new Error("helperEntry.executable is not reachable inside the user namespace"));
});

// Kills: rejecting every root-owned executable.
test("accepts a root-owned 0755 executable", () => {
  expect(
    compiled({ fs: helperFs(root, (path) => (path === executable ? 0 : 2000)) }).argv(
      "dependency",
      "verify",
      [root],
    ),
  ).toEqual(["unshare", "--", executable, "__cell-helper", "1", "dependency", "verify", root]);
});

// Kills: requiring execute instead of read permission on a root-owned bundle.
test("requires other-read permission on a root-owned bundle", () => {
  const script = makeFile("host.js", 0o640);
  const runtime = {
    ...stubRuntime(root, executable),
    main: script,
    fs: helperFs(root, (path) => (path === script ? 0 : 2000)),
  };
  const launch = (): ReturnType<typeof createHelperLauncher> =>
    createHelperLauncher({ executable, script }, 2000, runtime);
  expect(launch).toThrow(
    new Error("helperEntry.script is not reachable inside the user namespace"),
  );
  chmodSync(script, 0o644);
  expect(launch().argv("workspace", "pending", [root])).toContain(script);
});

// Kills: launching before the dispatcher has been installed.
test("requires runCellHelperIfRequested in the host entry", () => {
  expect(() => compiled({ dispatchInstalled: () => false })).toThrow(
    new Error("helperEntry requires runCellHelperIfRequested in the host entry"),
  );
});

// Kills: allowing an executable other than the running image.
test("rejects the wrong executable identity", () => {
  expect(() => compiled({ execPath: makeFile("different-host") })).toThrow(
    "helperEntry does not match the running image",
  );
});

// Kills: treating a bundled host with no configured script as a compiled image.
test("requires the script for a bundled image", () => {
  expect(() => compiled({ main: makeFile("host.js") })).toThrow(
    "helperEntry does not match the running image",
  );
});

// Kills: launching a script other than the running bundle.
test("rejects the wrong bundled script", () => {
  const script = makeFile("host.js");
  const main = makeFile("different-host.js");
  expect(() =>
    createHelperLauncher({ executable, script }, 2000, { ...stubRuntime(root, executable), main }),
  ).toThrow("helperEntry does not match the running image");
});

// Kills: accepting a script configuration for a compiled host.
test("rejects a script for a compiled image", () => {
  const script = makeFile("host.js");
  expect(() =>
    createHelperLauncher({ executable, script }, 2000, stubRuntime(root, executable)),
  ).toThrow("helperEntry does not match the running image");
});

// Kills: pinning the stat for an inode whose owner and mode were not validated by lstat.
test.each(["executable", "script"] as const)(
  "refuses a different %s inode during pinning",
  (field) => {
    const script = makeFile("host.js", 0o644);
    const entry = { executable, script };
    const fs = helperFs(root);
    expect(() =>
      createHelperLauncher(entry, 2000, {
        ...stubRuntime(root, executable),
        main: script,
        fs: {
          ...fs,
          stat: (path) => {
            const info = fs.stat(path);
            return path === entry[field] ? { ...info, ino: info.ino + 1 } : info;
          },
        },
      }),
    ).toThrow(new Error(`helperEntry.${field} identity changed during validation`));
  },
);

// Kills: ignoring size or mtime in either pin, or spawning a dependency helper after its pin fails.
test.each([
  ["executable", "size"],
  ["executable", "mtimeMs"],
  ["script", "size"],
  ["script", "mtimeMs"],
] as const)("refuses an in-place %s rewrite that changes only %s", async (field, changed) => {
  const script = makeFile("host.js", 0o644);
  const entry = { executable, script };
  const path = entry[field];
  const start = 1_700_000_000;
  utimesSync(path, start, start);
  const before = statSync(path);
  const launcher = createHelperLauncher(entry, 2000, {
    ...stubRuntime(root, executable),
    main: script,
  });

  writeFileSync(path, changed === "size" ? "new host" : "next");
  utimesSync(path, start, changed === "mtimeMs" ? start + 60 : start);
  const after = statSync(path);
  expect([after.dev, after.ino]).toEqual([before.dev, before.ino]);
  expect(after[changed]).not.toBe(before[changed]);
  const unchanged = changed === "size" ? "mtimeMs" : "size";
  expect(after[unchanged]).toBe(before[unchanged]);

  expect(() => launcher.argv("workspace", "pending", [root])).toThrow(SyncUnavailable);
  let runs = 0;
  const result = await runDependencyHelper(
    {
      launcher,
      base: (argv) => ({ argv, env: {} }),
      run: () => {
        runs += 1;
        throw new Error("unexpected dependency launch");
      },
      runMove: () => Promise.reject(new Error("unexpected dependency launch")),
    },
    "verify",
    [root],
  );
  expect(result).toEqual({ code: 6, stdout: new Uint8Array(), ended: true });
  expect(runs).toBe(0);
});

// Kills: spawning either kind after a rename replacement invalidates its running image.
test("rename replacement refuses workspace and dependency launches before spawn", async () => {
  const state = await harness({
    helperEntry: { executable },
    internals: { helperRuntime: stubRuntime(root, executable) },
  });
  try {
    const launcher = compiled();
    renameSync(makeFile("replacement"), executable);
    expect(await failure(state.backend.hasUnfinishedWorkspacePublish("lease"))).toBeInstanceOf(
      SyncUnavailable,
    );
    let runs = 0;
    const result = await runDependencyHelper(
      {
        launcher,
        base: (argv) => ({ argv, env: {} }),
        run: () => {
          runs += 1;
          throw new Error("unexpected dependency launch");
        },
        runMove: () => Promise.reject(new Error("unexpected dependency launch")),
      },
      "verify",
      [root],
    );
    expect(result).toEqual({ code: 6, stdout: new Uint8Array(), ended: true });
    expect(runs).toBe(0);
    expect(await Bun.file(state.argvLog).exists()).toBe(false);
  } finally {
    await cleanup(state.root);
  }
});

// Kills: continuing after the executable stat fails.
test("refuses launch after the executable is deleted", () => {
  const launcher = compiled();
  rmSync(executable);
  expect(() => launcher.argv("workspace", "pending", [root])).toThrow(SyncUnavailable);
});

// Kills: pinning only the executable identity and launching a changed bundle.
test("refuses launch after the script is replaced", () => {
  const script = makeFile("host.js");
  const launcher = createHelperLauncher({ executable, script }, 2000, {
    ...stubRuntime(root, executable),
    main: script,
  });
  renameSync(makeFile("replacement.js"), script);
  expect(() => launcher.argv("workspace", "pending", [root])).toThrow(SyncUnavailable);
});

// Kills: allowing source-mode helpers from the compiled virtual filesystem.
test("source mode refuses a virtual helper path", () => {
  rejectsSource({
    helperPaths: { dependency: executable, workspace: "/$bunfs/workspace-helper.ts" },
  });
});

// Kills: deferring a missing source helper to the first spawn.
test("source mode refuses a missing helper", () => {
  rejectsSource({ helperPaths: { dependency: join(root, "absent"), workspace: executable } });
});

// Kills: letting the source helper runtime depend on PATH.
test("source mode refuses a non-absolute runtime", () => {
  rejectsSource({ argv0: "bun" });
});

// Kills: treating an absolute virtual runtime as a usable source-mode executable.
test("source mode refuses a virtual runtime", () => {
  rejectsSource({ argv0: "/$bunfs/bun" });
});

// Kills: retrying source-path stats on every source-mode launch.
test("source mode does not stat per launch", () => {
  const launcher = createHelperLauncher(undefined, 2000, stubRuntime(root, executable));
  rmSync(executable);
  expect(launcher.argv("dependency", "verify", [root])).toEqual([
    "unshare",
    "--",
    bun,
    "--no-env-file",
    executable,
    "verify",
    root,
  ]);
});

// Kills: making the dispatcher import the backend or other host initialization.
test("dispatcher static imports stay in the helper closure allowlist", async () => {
  const source = await Bun.file(new URL("../../src/linux/helper-entry.ts", import.meta.url)).text();
  const imports = new Bun.Transpiler({ loader: "ts" }).scanImports(source);
  const allowed = new Set([
    "./dependency-helper.js",
    "./workspace-helper.js",
    "./workspace-fs.js",
    "./workspace-protocol.js",
    "./helper-protocol.js",
    "./helper-wiring.js",
  ]);
  expect(imports.length).toBeGreaterThan(0);
  for (const specifier of imports) {
    expect(specifier.kind).toBe("import-statement");
    expect(allowed.has(specifier.path) || specifier.path.startsWith("node:")).toBe(true);
  }
});
