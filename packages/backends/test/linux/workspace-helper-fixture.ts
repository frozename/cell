// Fake Podman uses the real worker and dirfd operations. On macOS only, supply
// the equivalent Darwin libc ABI and a temp-directory statfs implementation.
import { suffix } from "bun:ffi";
import { statfs } from "node:fs/promises";

import { linuxWorkspaceFilesystem, WorkspaceFilesystem } from "#linux-workspace-fs";
import { workspaceHelperMain } from "#linux-workspace-helper";

export function portableWorkspaceFilesystem(): WorkspaceFilesystem {
  return suffix === "dylib"
    ? new WorkspaceFilesystem({
        library: "/usr/lib/libSystem.B.dylib",
        errnoSymbol: "__error",
        atCwd: -2,
        atRemoveDir: 0x80,
        atNoFollow: 0x20,
        freeSpace: async (_parentFd, path) => await statfs(path, { bigint: true }),
      })
    : linuxWorkspaceFilesystem();
}

if (import.meta.main) await workspaceHelperMain(portableWorkspaceFilesystem);
