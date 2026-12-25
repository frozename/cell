import type { Dirent } from "node:fs";

import { readdir } from "node:fs/promises";

/** Names the child cgroups of a cgroup directory. */
export type ListCgroups = (path: string) => Promise<readonly string[]>;

const CGROUP_ROOT = "/sys/fs/cgroup";
// A unit below a user's systemd slices sits six levels down; a custom parent adds a few more.
const MAX_DEPTH = 12;

/** Runs a read only on a path that is the cgroup tree's root or stays below it. */
function inCgroupTree<T, Args extends unknown[]>(
  path: string,
  read: (path: string, ...args: Args) => T,
  ...args: Args
): T {
  const parts = path.slice(CGROUP_ROOT.length).split("/").slice(1);
  if (!`${path}/`.startsWith(`${CGROUP_ROOT}/`) || parts.some((part) => /^\.{0,2}$/.test(part)))
    throw new Error("invalid cgroup path");
  return read(path, ...args);
}

/** The host's own listing: in cgroupfs every directory is a child cgroup and none is a link. */
export async function childCgroups(path: string): Promise<string[]> {
  const entries = await inCgroupTree<Promise<Dirent[]>, [{ withFileTypes: true }]>(path, readdir, {
    withFileTypes: true,
  });
  return entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name);
}

/**
 * Finds the cgroup a unit of this container left with the child `home`: a directory that has it
 * and that is, or lies below, one whose name carries the container's ID. A stopped unit's cgroup
 * can be found no other way, since the runtime reports no cgroup for a container that is not
 * running. The walk reads names only, to a bounded depth, and an unreadable directory is skipped.
 */
export async function findUnitWithHome(search: {
  readonly root: string;
  readonly containerId: string;
  readonly home: string;
  readonly list: ListCgroups;
}): Promise<string | undefined> {
  const { root, containerId, home, list } = search;
  const pending = [{ path: root, depth: 0, named: false }];
  for (let next = pending.shift(); next !== undefined; next = pending.shift()) {
    const { path, depth, named } = next;
    const children = await list(path).catch((): string[] => []);
    if (named && children.includes(home)) return path;
    if (depth === MAX_DEPTH) continue;
    for (const child of children)
      pending.push({
        path: `${path}/${child}`,
        depth: depth + 1,
        named: named || child.split(/[^\dA-Za-z]+/).includes(containerId),
      });
  }
  return undefined;
}
