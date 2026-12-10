import { SyncReject, SyncUnavailable } from "@cell/executor";

import type { WorkspaceFilesystem } from "./workspace-fs.js";

import { isSafeId } from "./validation.js";

export const absentTreeExit = 3;
export type TreeCommand = (
  argv: string[],
) => Promise<{ readonly code: number; readonly stdout: string }>;

export async function runTreeCommand(cmd: string[]): ReturnType<TreeCommand> {
  const child = Bun.spawn({
    cmd,
    // The helper already fchdir'd to the no-follow directory handle.
    cwd: ".",
    env: { LC_ALL: "C" },
    stdin: "ignore",
    stderr: "ignore",
    stdout: "pipe",
  });
  const [code, stdout] = await Promise.all([child.exited, new Response(child.stdout).text()]);
  return { code, stdout };
}

const mountEscape = new Map([
  [" ", "\\040"],
  ["\t", "\\011"],
  ["\n", "\\012"],
  ["\\", "\\134"],
]);

async function assertUnmounted(command: TreeCommand, path: string): Promise<void> {
  const escaped = path.replaceAll(
    /[ \t\n\\]/gu,
    (character) => mountEscape.get(character) ?? character,
  );
  const { code, stdout } = await command(["/bin/cat", "/proc/self/mountinfo"]);
  if (code !== 0 || stdout === "") throw new SyncUnavailable("could not check workspace mounts");
  for (const line of stdout.split("\n")) {
    if (line === "") continue;
    const target = line.split(" ", 5)[4];
    if (target === undefined) throw new SyncUnavailable("could not check workspace mounts");
    // Device checks in du and rm do not detect same-device bind mounts.
    if (target === escaped || target.startsWith(`${escaped}/`)) throw new SyncReject();
  }
}

async function count(command: TreeCommand, id: string, flags: string[]): Promise<string> {
  const { code, stdout } = await command(["/usr/bin/du", "-P", "-sx", ...flags, "--", id]);
  const value = /^(\d+)\t/u.exec(stdout)?.[1];
  if (code !== 0 || value === undefined) throw new SyncUnavailable("could not measure workspace");
  return value;
}

async function measure(command: TreeCommand, leaseId: string): Promise<void> {
  const bytes = await count(command, leaseId, ["-B1"]);
  // Count directory entries even when multiple hardlinks share the same allocated blocks.
  const inodes = await count(command, leaseId, ["--inodes", "--count-links"]);
  await Bun.write(Bun.stdout, `${bytes}\t${inodes}\n`);
}

async function remove(command: TreeCommand, leaseId: string): Promise<void> {
  const { code } = await command([
    "/bin/rm",
    "-rf",
    "--one-file-system",
    "--preserve-root=all",
    "--",
    leaseId,
  ]);
  if (code !== 0) throw new SyncUnavailable("could not remove workspace");
}

export async function workspaceTreeAction(
  fs: WorkspaceFilesystem,
  parentFd: number,
  parentPath: string,
  action: "measure-tree" | "remove-tree",
  leaseId: string | undefined,
  command: TreeCommand,
): Promise<number> {
  if (leaseId === undefined || !isSafeId(leaseId)) throw new SyncReject();
  const workspaceFd = fs.childDirectory(parentFd, leaseId);
  if (workspaceFd === undefined && action === "measure-tree") return absentTreeExit;
  if (workspaceFd !== undefined) {
    try {
      await fs.assertSameDevice(parentFd, workspaceFd);
      // The parent is node-owned and never mounted into a sandbox. Anchor the tools
      // here so a replaced path ancestor cannot retarget traversal.
      fs.enterDirectory(parentFd);
      await assertUnmounted(command, `${parentPath}/${leaseId}`);
      if (action === "measure-tree") await measure(command, leaseId);
      else await remove(command, leaseId);
    } finally {
      fs.closeFd(workspaceFd);
    }
  }
  // A retry can observe a missing name before the original unlink was synced.
  if (action === "remove-tree") await fs.syncDirectory(parentFd);
  return 0;
}
