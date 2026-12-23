import { expect, test } from "bun:test";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { tempDirectory } from "./e2e/fixture.js";
import { assertWorkspaceRootClean, StaleWorkspaceRootError } from "./e2e/workspace-root.js";

async function withRoot(use: (root: string) => Promise<void>): Promise<void> {
  const parent = await tempDirectory("workspace-root");
  try {
    await use(join(parent, "workspaces"));
  } finally {
    await rm(parent, { recursive: true, force: true });
  }
}

async function rejection(root: string): Promise<unknown> {
  return await assertWorkspaceRootClean(root).then(
    () => undefined,
    (error: unknown) => error,
  );
}

// Kills: reporting an empty root as stale, or failing without reading the root's entries.
test("an empty workspace root passes", async () => {
  await withRoot(async (root) => {
    await mkdir(root);
    expect(await rejection(root)).toBeUndefined();
  });
});

// Kills: listing the backend's permanent .stage directory as a leftover.
test("a workspace root that holds only an empty .stage passes", async () => {
  await withRoot(async (root) => {
    await mkdir(join(root, ".stage"), { recursive: true });
    expect(await rejection(root)).toBeUndefined();
  });
});

// Kills: treating a root that does not exist yet, as on the first run on a host, as stale, or letting its ENOENT escape.
test("a missing workspace root passes", async () => {
  await withRoot(async (root) => {
    expect(await rejection(root)).toBeUndefined();
  });
});

// Kills: passing a root with a leftover lease workspace, dropping or reordering a leftover in the error, listing .stage itself, or omitting the podman unshare removal command.
test("leftover lease workspaces fail with an error that names each one and how to remove it", async () => {
  await withRoot(async (root) => {
    await mkdir(join(root, ".stage"), { recursive: true });
    await mkdir(join(root, "lease-b", "workspace"), { recursive: true });
    await writeFile(join(root, "lease-a"), "");
    const error = await rejection(root);
    expect(error).toBeInstanceOf(StaleWorkspaceRootError);
    expect(error).toMatchObject({
      name: "StaleWorkspaceRootError",
      entries: ["lease-a", "lease-b"],
      message: [
        `Workspace root ${root} holds entries left by an earlier run:`,
        "  lease-a",
        "  lease-b",
        "This run's GC cannot collect them, so the GC test would fail. Remove them before running again.",
        "Files written from inside the container can only be removed inside the Podman user namespace:",
        `  podman unshare rm -rf --one-file-system -- ${root}/lease-a`,
        `  podman unshare rm -rf --one-file-system -- ${root}/lease-b`,
      ].join("\n"),
    });
  });
});

// Kills: skipping the contents of .stage, which the GC test also requires to be empty.
test("a leftover inside .stage fails and is named by its path under the root", async () => {
  await withRoot(async (root) => {
    await mkdir(join(root, ".stage", "batch-1"), { recursive: true });
    const error = await rejection(root);
    expect(error).toBeInstanceOf(StaleWorkspaceRootError);
    expect(error).toMatchObject({
      entries: [".stage/batch-1"],
      message: [
        `Workspace root ${root} holds entries left by an earlier run:`,
        "  .stage/batch-1",
        "This run's GC cannot collect them, so the GC test would fail. Remove them before running again.",
        "Files written from inside the container can only be removed inside the Podman user namespace:",
        `  podman unshare rm -rf --one-file-system -- ${root}/.stage/batch-1`,
      ].join("\n"),
    });
  });
});
