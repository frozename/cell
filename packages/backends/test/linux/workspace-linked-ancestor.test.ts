import { SyncReject } from "@cell/executor";
import { expect, test } from "bun:test";
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { collectDependencyInputs } from "#linux-dependency-inputs";

import { failure } from "./harness.js";
import { portableWorkspaceFilesystem } from "./workspace-helper-fixture.js";

function rejection(open: () => unknown): unknown {
  try {
    open();
  } catch (error) {
    return error;
  }
  return undefined;
}

async function linkedScratch(run: (scratch: string) => Promise<void>): Promise<void> {
  // The real path, so that only the link the test makes lies on the walk from the root.
  const scratch = await realpath(await mkdtemp(join(tmpdir(), "cell-linked-ancestor-")));
  try {
    await mkdir(join(scratch, "real", "inner", "workspace"), { recursive: true });
    await writeFile(join(scratch, "real", "inner", "workspace", "package.json"), "{}");
    await symlink(join(scratch, "real"), join(scratch, "link"));
    await run(scratch);
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

// Kills: following a link above the workspace root, by dropping O_NOFOLLOW from the ancestor
// walk or by reading a link's ELOOP or ENOTDIR as an absent directory.
test("the workspace reader refuses a linked ancestor directory and never reads through it", async () => {
  await linkedScratch(async (scratch) => {
    const fs = portableWorkspaceFilesystem();
    const real = fs.openWorkspace(join(scratch, "real", "inner", "workspace"));
    fs.closeFd(real.workspaceFd);
    fs.closeFd(real.parentFd);

    const linked = join(scratch, "link", "inner", "workspace");
    for (const open of [
      (): unknown => fs.openWorkspace(linked),
      (): unknown => fs.openParent(join(scratch, "link", "inner")),
    ]) {
      const error = rejection(open);
      expect(error).toBeInstanceOf(SyncReject);
      expect(error).toHaveProperty("message", "Invalid workspace synchronization");
    }

    const scratchFd = fs.openParent(scratch);
    try {
      expect(fs.childDirectory(scratchFd, "missing")).toBeUndefined();
      expect(rejection(() => fs.childDirectory(scratchFd, "link"))).toBeInstanceOf(SyncReject);
      expect(rejection(() => fs.pathParent(scratchFd, ["link", "inner"]))).toBeInstanceOf(
        SyncReject,
      );
    } finally {
      fs.closeFd(scratchFd);
    }

    expect(await failure(collectDependencyInputs(fs, linked))).toBeInstanceOf(SyncReject);
  });
});
