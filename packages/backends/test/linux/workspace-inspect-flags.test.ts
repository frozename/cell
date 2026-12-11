import { suffix } from "bun:ffi";
import { expect, test } from "bun:test";
import { constants } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { WorkspaceFilesystem } from "#linux-workspace-fs";

// Kills: regular-flags-follow. The fake libc returns exactly the flags passed to openat.
// The first compiler run on a fresh macOS runner can take several seconds.
test("opens regular files with no-follow and non-blocking flags", async () => {
  const dir = await mkdtemp(join(tmpdir(), "cell-inspect-flags-"));
  try {
    const source = join(dir, "flags.c");
    const library = join(dir, `flags.${suffix}`);
    await writeFile(
      source,
      `#include <unistd.h>
int openat(int fd, const char *path, int flags, ...) { return getpid() > 0 ? flags : -1; }
`,
    );
    const compiler = Bun.spawn(["/usr/bin/cc", "-shared", "-fPIC", source, "-o", library], {
      stderr: "pipe",
    });
    const diagnostic = await new Response(compiler.stderr).text();
    expect(await compiler.exited, diagnostic).toBe(0);
    const fs = new WorkspaceFilesystem({
      library,
      errnoSymbol: suffix === "dylib" ? "__error" : "__errno_location",
      atCwd: 0,
      atRemoveDir: 0,
      atNoFollow: 0,
      linkHandle: 0,
      freeSpace: (): Promise<{ bavail: bigint; bsize: bigint; ffree: bigint }> =>
        Promise.resolve({ bavail: 0n, bsize: 0n, ffree: 0n }),
    });
    expect(fs.openRegular(0, "file")).toBe(
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}, 30_000);
