import { afterAll, beforeAll, expect } from "bun:test";
import { lstat, mkdir, readdir } from "node:fs/promises";
import { join } from "node:path";
import { getgid, getuid } from "node:process";

import { LinuxContainerBackend } from "#linux-backend";

import { image, podman, root } from "./backend-fixture.js";
import { realPodmanGate, realPodmanTest } from "./preflight.js";

const ready = await realPodmanGate();
const test = realPodmanTest(ready);

const workspaceRoot = join(root, "stage-slots");
const slot = "slot-0";
const stage = join(workspaceRoot, slot, ".stage");
const leaseId = "slot-stage-leftover";

function backend(): LinuxContainerBackend {
  const uid = getuid?.();
  const gid = getgid?.();
  if (uid === undefined || gid === undefined) throw new Error("Linux identity unavailable");
  return new LinuxContainerBackend({
    root,
    workspaceRoot,
    dependencyRoot: join(root, "dependencies"),
    podmanPath: "/usr/bin/podman",
    imageAllowlist: [image],
    envAllowlist: [],
    home: join(root, "podman", "home"),
    configHome: join(root, "podman", "config"),
    containersConfig: join(root, "podman", "containers.conf"),
    serviceUid: uid,
    serviceGid: gid,
    identityProvider: () => ({ uid, gid }),
    workspaceSlots: [slot],
  });
}

async function removeSlots(): Promise<void> {
  await podman(["unshare", "/bin/rm", "-rf", "--one-file-system", "--", workspaceRoot]);
}

beforeAll(async () => {
  if (!ready) return;
  for (const path of ["dependencies", "podman/home", "podman/config"])
    await mkdir(join(root, path), { recursive: true });
  await removeSlots();
  await mkdir(join(workspaceRoot, slot), { recursive: true });
});

afterAll(async () => {
  if (ready) await removeSlots();
});

// Kills: clearing a slot's leftover stage outside the user namespace, where a staged directory owned by a subordinate uid cannot be entered.
test("a real slot is bound again after a batch owned by a subordinate uid was left in its stage", async () => {
  const batch = join(stage, "a".repeat(64));
  await mkdir(batch, { recursive: true, mode: 0o700 });
  await podman([
    "unshare",
    "/bin/sh",
    "-c",
    'mkdir -m 0700 "$1/0" && echo staged > "$1/1" && chown 1000:1000 "$1/0" "$1/1"',
    "sh",
    batch,
  ]);
  expect((await lstat(join(batch, "0"))).uid).not.toBe(getuid?.());
  const service = backend();
  try {
    expect(await service.createWorkspace(leaseId, slot)).toBe(
      join(workspaceRoot, slot, "workspace"),
    );
    expect(await readdir(stage)).toEqual([]);
    expect((await lstat(stage)).uid).toBe(Number(getuid?.()));
  } finally {
    await service.removeWorkspaceTree(leaseId);
  }
}, 60_000);
