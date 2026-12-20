import { afterAll, beforeAll, expect } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getgid, getuid } from "node:process";

import { LinuxContainerBackend } from "#linux-backend";

import { realPodmanGate, realPodmanTest } from "./preflight.js";

const ready = await realPodmanGate();
const test = realPodmanTest(ready);

const image =
  "docker.io/library/redis@sha256:6b645a37f49b0546582468706b32e71a8b7fbb5ba4583d0f9e27a8004716b738";
const root = join(tmpdir(), "cell-podman-integration");
const storageRoot = join(root, "podman", "root");
const identity = serviceIdentity();
const createdLease = "inventory-created";
const pausedLease = "inventory-paused";
const exitedLease = "inventory-exited";
const fetchLease = "inventory-fetch";
const createdUnit = `cell-${createdLease}`;
const pausedUnit = `cell-${pausedLease}`;
const exitedUnit = `cell-${exitedLease}`;
const fetchUnit = `cell.fetch-${fetchLease}`;
const leaseIds = [createdLease, pausedLease, exitedLease, fetchLease] as const;
const units = [createdUnit, pausedUnit, exitedUnit, fetchUnit] as const;
const backend = new LinuxContainerBackend({
  root,
  workspaceRoot: join(root, "workspaces"),
  dependencyRoot: join(root, "dependencies"),
  imageAllowlist: [image],
  podmanPath: "/usr/bin/podman",
  home: join(root, "podman", "home"),
  configHome: join(root, "podman", "config"),
  containersConfig: join(root, "podman", "containers.conf"),
  serviceUid: identity.uid,
  serviceGid: identity.gid,
  identityProvider: (): { readonly uid: number; readonly gid: number } => identity,
  envAllowlist: ["CI"],
});

function serviceIdentity(): { readonly uid: number; readonly gid: number } {
  const uid = getuid?.();
  const gid = getgid?.();
  if (uid === undefined || gid === undefined)
    throw new Error("Linux service identity is unavailable");
  return { uid, gid };
}

async function podman(args: readonly string[]): Promise<string> {
  const child = Bun.spawn({
    cmd: [
      "/usr/bin/podman",
      "--root",
      storageRoot,
      "--runroot",
      `/run/user/${String(identity.uid)}/cell-podman`,
      ...args,
    ],
    env: {
      HOME: join(root, "podman", "home"),
      XDG_CONFIG_HOME: join(root, "podman", "config"),
      CONTAINERS_CONF: join(root, "podman", "containers.conf"),
      PATH: "/usr/bin:/bin",
      XDG_RUNTIME_DIR: `/run/user/${String(identity.uid)}`,
      DBUS_SESSION_BUS_ADDRESS: `unix:path=/run/user/${String(identity.uid)}/bus`,
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [output, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  if (code !== 0)
    throw new Error(`Podman command failed (${String(code)}): ${stderr.slice(0, 4096)}`);
  return output;
}

async function removeUnit(unit: string): Promise<void> {
  const child = Bun.spawn({
    cmd: [
      "/usr/bin/podman",
      "--root",
      storageRoot,
      "--runroot",
      `/run/user/${String(identity.uid)}/cell-podman`,
      "rm",
      "--force",
      "--volumes",
      "--time",
      "0",
      unit,
    ],
    env: {
      HOME: join(root, "podman", "home"),
      XDG_CONFIG_HOME: join(root, "podman", "config"),
      CONTAINERS_CONF: join(root, "podman", "containers.conf"),
      PATH: "/usr/bin:/bin",
      XDG_RUNTIME_DIR: `/run/user/${String(identity.uid)}`,
      DBUS_SESSION_BUS_ADDRESS: `unix:path=/run/user/${String(identity.uid)}/bus`,
    },
    stdout: "ignore",
    stderr: "ignore",
  });
  await child.exited;
}

async function createShellUnit(unit: string, script: string): Promise<void> {
  await removeUnit(unit);
  await podman(["create", "--name", unit, "--entrypoint", "/bin/sh", image, "-c", script]);
}

beforeAll(async () => {
  if (!ready) return;
  for (const unit of units) await removeUnit(unit);
  await createShellUnit(createdUnit, "while :; do sleep 1; done");
  await createShellUnit(pausedUnit, "while :; do sleep 1; done");
  await createShellUnit(exitedUnit, "true");
  await createShellUnit(fetchUnit, "while :; do sleep 1; done");
  await podman(["start", pausedUnit]);
  await podman(["pause", pausedUnit]);
  await podman(["start", exitedUnit]);
  await podman(["wait", exitedUnit]);
});

afterAll(async () => {
  if (!ready) return;
  for (const unit of units) await removeUnit(unit);
});

// Kills: treating created, paused or exited containers, or a lease-owned fetch container, as absent
// from the real Podman inventory.
test("real Podman inventory includes lease units in every unremoved state", async () => {
  const live = await backend.listLiveLeaseIds();
  expect(leaseIds.map((id) => live.has(id))).toEqual([true, true, true, true]);
});
