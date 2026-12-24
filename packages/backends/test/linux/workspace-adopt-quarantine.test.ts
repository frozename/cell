import { isMoveUnsettled, SyncReject } from "@cell/executor";
import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { WorkspaceRemoval } from "#linux-workspace-removal";
import { type TreeCommand, workspaceMoveAction } from "#linux-workspace-tree";

import { cleanup, harness, rejectionReason } from "./harness.js";
import { portableWorkspaceFilesystem } from "./workspace-helper-fixture.js";

type CommandResult = Awaited<ReturnType<ConstructorParameters<typeof WorkspaceRemoval>[3]>>;

const key = (id: string): string => createHash("sha256").update(id).digest("hex");

// Kills: copying instead of renaming, or quarantining outside the reserved sibling.
test("adopt and quarantine rename the tree between the root and .quarantine", async () => {
  const state = await harness({ workspaceSync: true });
  try {
    const { backend, root, argvLog } = state;
    const parent = await realpath(join(root, "workspaces"));
    await mkdir(join(parent, "donor"));
    await writeFile(join(parent, "donor", "keep"), "kept");
    expect(await backend.adoptWorkspaceTree("donor", "adopted")).toBe(
      join(root, "workspaces", "adopted"),
    );
    expect(await Bun.file(join(parent, "adopted", "keep")).text()).toBe("kept");
    expect(await Bun.file(join(parent, "donor")).exists()).toBe(false);
    await backend.quarantineWorkspaceTree("adopted");
    expect(await Bun.file(join(parent, ".quarantine", "adopted", "keep")).text()).toBe("kept");
    expect(await Bun.file(join(parent, "adopted")).exists()).toBe(false);
    const info = await stat(join(parent, ".quarantine"));
    expect(info.mode & 0o777).toBe(0o700);
    const log = await readFile(argvLog, "utf8");
    expect(log).toContain(`\nadopt-tree\n${parent}\n${key("donor")}\ndonor\nadopted\n`);
    expect(log).toContain(`\nquarantine-tree\n${parent}\n${key("adopted")}\nadopted\n`);
  } finally {
    await cleanup(state.root);
  }
});

// Kills: overwriting an existing target, following a link leaf, or inventing a missing tree.
test("adopt and quarantine refuse existing targets, symlink leaves and missing trees", async () => {
  const { root, backend } = await harness({ workspaceSync: true });
  try {
    const parent = join(root, "workspaces");
    await mkdir(join(parent, "donor"));
    await mkdir(join(parent, "adopted"));
    expect(await rejectionReason(backend.adoptWorkspaceTree("donor", "adopted"))).toContain(
      "adoption",
    );
    const outside = join(root, "outside");
    await mkdir(outside);
    await symlink(outside, join(parent, "linked"));
    expect(await rejectionReason(backend.adoptWorkspaceTree("linked", "new-id"))).toContain(
      "adoption",
    );
    expect(await rejectionReason(backend.quarantineWorkspaceTree("linked"))).toContain(
      "quarantine",
    );
    expect(await rejectionReason(backend.adoptWorkspaceTree("missing", "new-id"))).toContain(
      "adoption",
    );
    expect((await lstat(join(parent, "linked"))).isSymbolicLink()).toBe(true);
    expect(await Bun.file(join(parent, "new-id")).exists()).toBe(false);
  } finally {
    await cleanup(root);
  }
});

// Kills: accepting a reserved or escaping id for any of the five tree operations.
test("reserved and escaping ids are rejected by every tree operation", async () => {
  const { root, backend } = await harness({ workspaceSync: true });
  try {
    await mkdir(join(root, "workspaces", "donor"));
    for (const id of [".quarantine", ".stage", "../x"]) {
      expect(await rejectionReason(backend.createWorkspace(id))).toContain("invalid lease id");
      expect(await rejectionReason(backend.measureWorkspaceTree(id))).toContain("invalid lease id");
      expect(await rejectionReason(backend.removeWorkspaceTree(id))).toContain("invalid lease id");
      expect(await rejectionReason(backend.adoptWorkspaceTree(id, "new-id"))).toContain(
        "invalid lease id",
      );
      expect(await rejectionReason(backend.adoptWorkspaceTree("donor", id))).toContain(
        "invalid lease id",
      );
      expect(await rejectionReason(backend.quarantineWorkspaceTree(id))).toContain(
        "invalid lease id",
      );
    }
    expect(await Bun.file(join(root, "workspaces", ".quarantine")).exists()).toBe(false);
  } finally {
    await cleanup(root);
  }
});

// Kills: measuring or removing a quarantined tree under the wrong parent, or losing it to ordinary GC.
test("a quarantined tree is measured and removed under .quarantine only", async () => {
  const { root, backend, argvLog } = await harness({ workspaceSync: true });
  try {
    const parent = await realpath(join(root, "workspaces"));
    expect(await backend.measureQuarantinedTree("donor")).toBeUndefined();
    await backend.removeQuarantinedTree("donor");
    await mkdir(join(parent, "donor"));
    await writeFile(join(parent, "donor", "keep"), "kept");
    await backend.quarantineWorkspaceTree("donor");
    // Ordinary operations no longer see the tree; only the quarantine parent does.
    expect(await backend.measureWorkspaceTree("donor")).toBeUndefined();
    expect(await backend.measureQuarantinedTree("donor")).toEqual({ bytes: 4096, inodes: 1 });
    await backend.removeQuarantinedTree("donor");
    expect(await backend.measureQuarantinedTree("donor")).toBeUndefined();
    expect(await Bun.file(join(parent, ".quarantine", "donor")).exists()).toBe(false);
    const log = await readFile(argvLog, "utf8");
    const quarantine = join(parent, ".quarantine");
    expect(log).toContain(`\nmeasure-tree\n${quarantine}\n${key("donor")}\ndonor\n`);
    expect(log).toContain(`\nremove-tree\n${quarantine}\n${key("donor")}\ndonor\n`);
  } finally {
    await cleanup(root);
  }
});

// Kills: reporting an unresolvable .quarantine as absent, so a real quarantined
// tree is marked gone (or counted freed) without ever being removed.
test("an unresolvable .quarantine is an error, never proof of absence", async () => {
  const { root, backend } = await harness({ workspaceSync: true });
  try {
    await writeFile(join(root, "workspaces", ".quarantine"), "not a directory");
    expect(await rejectionReason(backend.measureQuarantinedTree("donor"))).not.toBe("resolved");
    expect(await rejectionReason(backend.removeQuarantinedTree("donor"))).not.toBe("resolved");
  } finally {
    await cleanup(root);
  }
});

// Kills: leaking an adopted donor's stage residue and publish marker, or a
// sweep that touches a tree or another lease's stage key.
test("a stage sweep clears only that id's residue and never removes a tree", async () => {
  const { root, backend, argvLog } = await harness({ workspaceSync: true });
  try {
    const parent = await realpath(join(root, "workspaces"));
    await mkdir(join(parent, "donor"));
    await backend.sweepWorkspaceStage("donor");
    expect((await stat(join(parent, "donor"))).isDirectory()).toBe(true);
    const log = await readFile(argvLog, "utf8");
    expect(log).toContain(`\nsweep\n${parent}\n${key("donor")}\n`);
    expect(log).toContain(`\nclear\n${parent}\n${key("donor")}\n`);
    expect(log).not.toContain("\nremove-tree\n");
    expect(await rejectionReason(backend.sweepWorkspaceStage("../x"))).toContain(
      "invalid lease id",
    );
  } finally {
    await cleanup(root);
  }
});

const launches = (log: string): number =>
  log.split("\n").filter((line) => line === "unshare").length;

// Kills: an adoption that leaves the donor's stage residue or publish marker behind, sweeps
// another lease's stage key, or spends extra helper launches on acquire to sweep the donor.
test("a plain adoption sweeps the donor's stage key in its one helper launch", async () => {
  const { root, backend, argvLog } = await harness({ workspaceSync: true });
  try {
    const parent = await realpath(join(root, "workspaces"));
    await mkdir(join(parent, "donor"));
    await writeFile(join(parent, "donor", "keep"), "kept");
    await mkdir(join(parent, ".stage", key("donor")), { recursive: true, mode: 0o700 });
    await writeFile(join(parent, ".stage", key("donor"), "residue"), "x");
    await writeFile(join(parent, ".stage", `${key("donor")}.publish`), "", { mode: 0o600 });
    await mkdir(join(parent, ".stage", key("other")), { mode: 0o700 });
    await writeFile(join(parent, ".stage", key("other"), "residue"), "y");
    await writeFile(argvLog, "");
    expect(await backend.adoptWorkspaceTree("donor", "adopted")).toBe(
      join(root, "workspaces", "adopted"),
    );
    expect(launches(await readFile(argvLog, "utf8"))).toBe(1);
    expect(await Bun.file(join(parent, "adopted", "keep")).text()).toBe("kept");
    expect((await readdir(join(parent, ".stage"))).sort()).toEqual([key("other")]);
    expect(await readdir(join(parent, ".stage", key("other")))).toEqual(["residue"]);
  } finally {
    await cleanup(root);
  }
});

// Kills: a plain renameat that replaces an empty directory created after the
// target probe, so a late adopt helper could replace a fresh workspace.
test("the adopt rename never replaces a target that appears after the probe", async () => {
  const parent = await realpath(await mkdtemp(join(tmpdir(), "cell-move-")));
  const fs = portableWorkspaceFilesystem();
  // The race: the probe saw no target, then provisionFresh created it.
  fs.probeEntry = (): undefined => undefined;
  const command: TreeCommand = () =>
    Promise.resolve({ code: 0, stdout: "1 1 0:1 / /elsewhere rw\n" });
  const parentFd = fs.openParent(parent);
  try {
    await mkdir(join(parent, "donor"));
    await writeFile(join(parent, "donor", "keep"), "kept");
    await mkdir(join(parent, "adopted"));
    let thrown: unknown;
    try {
      await workspaceMoveAction(fs, parentFd, parent, "adopt-tree", ["donor", "adopted"], command);
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(SyncReject);
    expect(await readdir(join(parent, "adopted"))).toEqual([]);
    expect(await Bun.file(join(parent, "donor", "keep")).text()).toBe("kept");
  } finally {
    fs.closeFd(parentFd);
    await rm(parent, { recursive: true, force: true });
  }
});

// Kills: treating a move helper that outlived its deadline like a settled failure,
// which let callers measure absence while the rename could still land.
test("a timed-out or unrunnable move helper reports an unsettled outcome", async () => {
  const root = await mkdtemp(join(tmpdir(), "cell-move-unsettled-"));
  try {
    let result: Partial<CommandResult> | Error = { timedOut: true, code: 124 };
    const removal = new WorkspaceRemoval(
      root,
      { argv: (_kind, action, args): string[] => ["/helper", action, ...args] },
      (argv) => ({ argv, env: {} }),
      (): Promise<CommandResult> =>
        result instanceof Error
          ? Promise.reject(result)
          : Promise.resolve({
              code: 0,
              stdout: new Uint8Array(),
              stderr: new Uint8Array(),
              timedOut: false,
              outputLimitReached: false,
              streamsClosedByBound: false,
              cpuS: 0,
              peakRssKiB: 0,
              ...result,
            }),
    );
    const settledFailure = async (move: Promise<unknown>): Promise<boolean> =>
      await move.then(
        () => {
          throw new Error("move unexpectedly succeeded");
        },
        (error: unknown) => {
          expect(error).toBeInstanceOf(Error);
          return !isMoveUnsettled(error);
        },
      );
    expect(await settledFailure(removal.adopt("donor", "adopted"))).toBe(false);
    expect(await settledFailure(removal.quarantine("donor"))).toBe(false);
    result = new Error("spawn failed");
    expect(await settledFailure(removal.adopt("donor", "adopted"))).toBe(false);
    expect(await settledFailure(removal.quarantine("donor"))).toBe(false);
    // A helper whose exit was observed is a settled failure the caller may measure after.
    result = { code: 1 };
    expect(await settledFailure(removal.adopt("donor", "adopted"))).toBe(true);
    expect(await settledFailure(removal.quarantine("donor"))).toBe(true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
