import { SyncReject, SyncUnavailable } from "@cell/executor";

import type { WorkspaceFilesystem } from "./workspace-fs.js";

import { isSafeId } from "./validation.js";

export const absentTreeExit = 3;
export const STAGE_LEAF = ".stage";
type OnLine = (line: string) => void;
export type TreeCommand = (
  argv: string[],
  onLine?: OnLine,
) => Promise<{ readonly code: number; readonly stdout: string }>;

async function readLines(stream: ReadableStream<Uint8Array>, onLine: OnLine): Promise<string> {
  const decoder = new TextDecoder();
  let pending = "";
  for await (const chunk of stream) {
    // The find format contains only ASCII metadata, never entry names.
    const lines = (pending + decoder.decode(chunk)).split("\n");
    pending = lines.pop() ?? "";
    for (const line of lines) onLine(line);
  }
  if (pending !== "") throw new SyncUnavailable("incomplete workspace measurement");
  return "";
}

export async function runTreeCommand(cmd: string[], onLine?: OnLine): ReturnType<TreeCommand> {
  const child = Bun.spawn({
    cmd,
    // The helper already fchdir'd to the no-follow directory handle.
    cwd: ".",
    env: { LC_ALL: "C" },
    stdin: "ignore",
    stderr: "ignore",
    stdout: "pipe",
  });
  const output =
    onLine === undefined ? new Response(child.stdout).text() : readLines(child.stdout, onLine);
  try {
    const [code, stdout] = await Promise.all([child.exited, output]);
    return { code, stdout };
  } catch (error) {
    child.kill();
    await child.exited;
    throw error;
  }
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
    // Device checks miss same-device bind mounts. This guard sees only the
    // podman-unshare mount namespace, so liveness depends on node eligibility
    // and createLease mounting only the lease-id directory.
    if (target === escaped || target.startsWith(`${escaped}/`)) throw new SyncReject();
  }
}

/** Multiply linked inodes one measurement remembers, which bounds the helper's memory. */
const HARDLINK_LIMIT = 250_000;

/**
 * Sums a walk's allocated bytes and names from `find` lines. Every name counts as an inode, but an
 * inode's blocks are charged once: on its first name, while at most `hardlinkLimit` multiply linked
 * inodes are remembered. Each name of an inode past the limit is charged its share of the blocks,
 * rounded up to a whole block, so a tree that holds all names of its inodes is never measured below
 * its size, or above it by more than one block a name.
 */
export class TreeUsageCounter {
  private readonly hardlinkLimit: number;
  private readonly hardlinks = new Set<number | string>();
  private device: string | undefined;
  private blocks = 0n;
  private names = 0n;

  constructor(hardlinkLimit = HARDLINK_LIMIT) {
    this.hardlinkLimit = hardlinkLimit;
  }

  add(line: string): void {
    const fields = /^([a-z?]) (\d+):(\d+) (\d+) (\d+)$/u.exec(line);
    if (fields === null) throw new SyncUnavailable("invalid workspace measurement");
    const [, type = "", device = "", inode = "", links = "", allocated = ""] = fields;
    this.names++;
    // Directory link counts include child directories rather than hardlinks to the entry.
    this.blocks +=
      type === "d" || links === "1"
        ? BigInt(allocated)
        : this.linkedBlocks(this.key(device, inode), BigInt(allocated), BigInt(links));
  }

  usage(): { readonly bytes: bigint; readonly inodes: bigint } {
    return { bytes: this.blocks * 512n, inodes: this.names };
  }

  /** A walk stays on one device, so its inode number alone, a much smaller key, almost always does. */
  private key(device: string, inode: string): number | string {
    this.device ??= device;
    const id = Number(inode);
    return device === this.device && Number.isSafeInteger(id) ? id : `${device}:${inode}`;
  }

  private linkedBlocks(key: number | string, allocated: bigint, links: bigint): bigint {
    if (this.hardlinks.has(key)) return 0n;
    if (this.hardlinks.size >= this.hardlinkLimit) {
      const holders = links === 0n ? 1n : links;
      return (allocated + holders - 1n) / holders;
    }
    this.hardlinks.add(key);
    return allocated;
  }
}

async function measure(command: TreeCommand, leaseId: string): Promise<void> {
  const counter = new TreeUsageCounter();
  const { code } = await command(
    ["/usr/bin/find", "-P", "./" + leaseId, "-xdev", "-printf", "%y %D:%i %n %b\\n"],
    (line) => {
      counter.add(line);
    },
  );
  const { bytes, inodes } = counter.usage();
  if (code !== 0 || inodes === 0n) throw new SyncUnavailable("could not measure workspace");
  await Bun.write(Bun.stdout, `${String(bytes)}\t${String(inodes)}\n`);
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

/** A slot's whole stage may be removed; it is the one reserved name a tree action accepts. */
function removesStage(action: "measure-tree" | "remove-tree", name: string): boolean {
  return action === "remove-tree" && name === STAGE_LEAF;
}

export async function workspaceTreeAction(
  fs: WorkspaceFilesystem,
  parentFd: number,
  parentPath: string,
  action: "measure-tree" | "remove-tree",
  leaseId: string | undefined,
  command: TreeCommand,
): Promise<number> {
  if (leaseId === undefined || !(isSafeId(leaseId) || removesStage(action, leaseId)))
    throw new SyncReject();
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

/**
 * Same-device rename of one direct child of a node-owned directory.
 * `adopt-tree` renames `<parent>/<from>` to `<parent>/<to>`, or — with a third
 * argument — to `<toParent>/<to>`; `quarantine-tree` renames it to
 * `<parent>/.quarantine/<from>`, or with a target name and a target parent to
 * `<toParent>/.quarantine/<to>`, creating the `.quarantine` sibling mode 0700
 * when missing. A slot layout uses the cross-directory forms: every slot keeps its tree under
 * the pool's shared name, so an adoption renames one slot's tree into another's,
 * and a quarantined tree takes the lease id under the workspace root's reserved
 * quarantine, where measurement and removal resolve it from the lease id alone.
 * An existing target, even one created concurrently, or any non-directory
 * source leaf is refused, and links are never followed. Reserved names fail isSafeId before any lookup.
 */
export async function workspaceMoveAction(
  fs: WorkspaceFilesystem,
  parentFd: number,
  parentPath: string,
  action: "adopt-tree" | "quarantine-tree",
  ids: string[],
  command: TreeCommand,
): Promise<number> {
  const { from, to } = moveNames(action, ids);
  const toParent = ids[2];
  const sourceFd = fs.childDirectory(parentFd, from);
  if (sourceFd === undefined) throw new SyncReject();
  try {
    await fs.assertSameDevice(parentFd, sourceFd);
    const targetFd = await openMoveTarget(fs, action, parentFd, toParent);
    const target = to;
    try {
      const existing = fs.probeEntry(targetFd, target);
      if (existing !== undefined) {
        fs.closeFd(existing);
        throw new SyncReject();
      }
      await assertUnmounted(command, `${parentPath}/${from}`);
      // The probe is only an early refusal: a target created after it (a fresh
      // workspace racing a late helper) must still never be replaced.
      fs.moveEntryExclusive(parentFd, from, targetFd, target);
      await fs.syncDirectory(targetFd);
      if (targetFd !== parentFd) await fs.syncDirectory(parentFd);
    } finally {
      if (targetFd !== parentFd) fs.closeFd(targetFd);
    }
  } finally {
    fs.closeFd(sourceFd);
  }
  return 0;
}

/**
 * The source and destination names of a move. An adoption must name its target;
 * a quarantine without one keeps the source name under `.quarantine`. A redirected
 * quarantine needs its name too: the target directory alone would leave the
 * renamed leaf's name undefined.
 */
function moveNames(
  action: "adopt-tree" | "quarantine-tree",
  ids: string[],
): { readonly from: string; readonly to: string } {
  const [from, to, toParent] = ids;
  if (from === undefined || !isSafeId(from) || (to !== undefined && !isSafeId(to)))
    throw new SyncReject();
  if (action === "adopt-tree" && to === undefined) throw new SyncReject();
  if (action === "quarantine-tree" && ids.length > 3) throw new SyncReject();
  if (action === "quarantine-tree" && toParent !== undefined && to === undefined)
    throw new SyncReject();
  return { from, to: to ?? from };
}

/**
 * The directory a move renames into: `toParent` itself for an adoption, or the
 * reserved `.quarantine` sibling of `toParent` — defaulting to the walked
 * parent — for a quarantine.
 */
async function openMoveTarget(
  fs: WorkspaceFilesystem,
  action: "adopt-tree" | "quarantine-tree",
  parentFd: number,
  toParent: string | undefined,
): Promise<number> {
  if (toParent === undefined)
    return action === "adopt-tree" ? parentFd : await fs.quarantineDirectory(parentFd);
  const anchor = fs.openParent(toParent);
  try {
    return action === "adopt-tree" ? anchor : await fs.quarantineDirectory(anchor);
  } catch (error) {
    fs.closeFd(anchor);
    throw error;
  }
}
