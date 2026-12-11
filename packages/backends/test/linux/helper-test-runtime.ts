import { lstatSync, realpathSync, type Stats, statSync } from "node:fs";
import { dirname, join } from "node:path";

import type { HelperRuntime } from "#linux-backend";

export function helperFs(
  root: string,
  uidFor: (path: string) => number = () => 2000,
  otherTrustedFile?: string,
): HelperRuntime["fs"] {
  const trustedAncestors = new Set<string>();
  for (const start of [
    dirname(root),
    ...(otherTrustedFile === undefined ? [] : [dirname(otherTrustedFile)]),
  ]) {
    for (let path = start; ; path = dirname(path)) {
      trustedAncestors.add(path);
      if (path === "/") break;
    }
  }

  function metadata(path: string, info: Stats): ReturnType<HelperRuntime["fs"]["stat"]> {
    return {
      dev: info.dev,
      ino: info.ino,
      size: info.size,
      mtimeMs: info.mtimeMs,
      uid: uidFor(path),
      mode: info.isDirectory() && trustedAncestors.has(path) ? info.mode & ~0o1022 : info.mode,
      isFile: () => info.isFile(),
      isDirectory: () => info.isDirectory(),
      isSymbolicLink: () => info.isSymbolicLink(),
    };
  }

  return {
    lstat: (path) => metadata(path, lstatSync(path)),
    stat: (path) => metadata(path, statSync(path)),
    realpath: realpathSync,
  };
}

export function stubRuntime(root: string, executable: string): HelperRuntime {
  return {
    argv0: Bun.argv[0],
    execPath: executable,
    main: join("/$bunfs", "root", "host"),
    helperPaths: { dependency: executable, workspace: executable },
    dispatchInstalled: () => true,
    fs: helperFs(root),
  };
}
