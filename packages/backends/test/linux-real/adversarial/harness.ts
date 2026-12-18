import type { CommandResult } from "@cell/backends";
import type { Resources } from "@cell/contract";

import { mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getgid, getuid } from "node:process";

import { LinuxContainerBackend } from "#linux-backend";

/**
 * The real-Podman side of the adversarial set: one rootless backend rooted where the other
 * linux-real suites root theirs (so the image and storage are shared), a unit lifecycle, and
 * the few host-side observations the criteria need.
 */

export const image =
  "docker.io/library/redis@sha256:6b645a37f49b0546582468706b32e71a8b7fbb5ba4583d0f9e27a8004716b738";

export const root = join(tmpdir(), "cell-podman-integration");
export const workspaceRoot = join(root, "workspaces");
const dependencyRoot = join(root, "dependencies");
const storageRoot = join(root, "podman", "root");

export type UnitKind = "check" | "build" | "terminal" | "scratch";

export interface UnitState {
  readonly running: boolean;
  readonly oomKilled: boolean;
}

export interface AdversarialHarness {
  /** Create the directories and container configuration the backend needs. */
  prepare(): Promise<void>;
  /** Host path of the lease workspace. */
  workspacePath(leaseId: string): string;
  start(leaseId: string, kind: UnitKind, limits: Resources): Promise<void>;
  /** Run a shell script inside the unit and return the backend's result. */
  run(leaseId: string, script: string, limits: Resources): Promise<CommandResult>;
  state(leaseId: string): Promise<UnitState>;
  release(leaseId: string): Promise<void>;
  /** Release every unit and workspace this harness started. */
  cleanup(): Promise<void>;
}

function serviceIdentity(): { readonly uid: number; readonly gid: number } {
  const uid = getuid?.();
  const gid = getgid?.();
  if (uid === undefined || gid === undefined)
    throw new Error("Linux service identity is unavailable");
  return { uid, gid };
}

function isUnitState(value: unknown): value is { State: { Running: boolean; OOMKilled: boolean } } {
  if (typeof value !== "object" || value === null || !("State" in value)) return false;
  const state = value.State;
  return (
    typeof state === "object" &&
    state !== null &&
    "Running" in state &&
    "OOMKilled" in state &&
    typeof state.Running === "boolean" &&
    typeof state.OOMKilled === "boolean"
  );
}

async function podman(args: readonly string[]): Promise<string> {
  const uid = getuid?.();
  if (uid === undefined) throw new Error("Linux service identity is unavailable");
  const child = Bun.spawn({
    cmd: [
      "/usr/bin/podman",
      "--root",
      storageRoot,
      "--runroot",
      `/run/user/${String(uid)}/cell-podman`,
      ...args,
    ],
    env: {
      HOME: join(root, "podman", "home"),
      XDG_CONFIG_HOME: join(root, "podman", "config"),
      CONTAINERS_CONF: join(root, "podman", "containers.conf"),
      PATH: "/usr/bin:/bin",
      XDG_RUNTIME_DIR: `/run/user/${String(uid)}`,
      DBUS_SESSION_BUS_ADDRESS: `unix:path=/run/user/${String(uid)}/bus`,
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

function makeBackend(): LinuxContainerBackend {
  const identity = serviceIdentity();
  return new LinuxContainerBackend({
    root,
    workspaceRoot,
    dependencyRoot,
    imageAllowlist: [image],
    podmanPath: "/usr/bin/podman",
    home: join(root, "podman", "home"),
    configHome: join(root, "podman", "config"),
    containersConfig: join(root, "podman", "containers.conf"),
    serviceUid: identity.uid,
    serviceGid: identity.gid,
    identityProvider: (): { readonly uid: number; readonly gid: number } => identity,
    envAllowlist: [],
  });
}

export function createHarness(): AdversarialHarness {
  const backend = makeBackend();
  const leases = new Set<string>();
  let invocations = 0;
  return {
    async prepare(): Promise<void> {
      await mkdir(workspaceRoot, { recursive: true });
      await mkdir(dependencyRoot, { recursive: true });
      await mkdir(join(root, "podman", "home"), { recursive: true });
      await mkdir(join(root, "podman", "config"), { recursive: true });
      await writeFile(
        join(root, "podman", "containers.conf"),
        '[engine]\ncgroup_manager = "systemd"\n',
      );
    },
    workspacePath: (leaseId) => join(workspaceRoot, leaseId),
    async start(leaseId, kind, limits): Promise<void> {
      leases.add(leaseId);
      await backend.createUnit({ leaseId, kind, limits, image });
      await backend.startUnit(leaseId);
    },
    async run(leaseId, script, limits): Promise<CommandResult> {
      invocations += 1;
      return await backend.execUnit({
        leaseId,
        execId: `adv-${String(invocations)}`,
        argv: ["/bin/sh", "-c", script],
        cwd: ".",
        env: {},
        stdin: null,
        limits,
        signal: new AbortController().signal,
      });
    },
    async state(leaseId): Promise<UnitState> {
      try {
        const parsed: unknown = JSON.parse(await podman(["inspect", `cell-${leaseId}`]));
        const first: unknown = Array.isArray(parsed) ? parsed[0] : undefined;
        if (!isUnitState(first)) return { running: false, oomKilled: false };
        return { running: first.State.Running, oomKilled: first.State.OOMKilled };
      } catch {
        // A unit the runtime no longer knows is a stopped unit.
        return { running: false, oomKilled: false };
      }
    },
    async release(leaseId): Promise<void> {
      await backend.releaseUnit(leaseId);
    },
    async cleanup(): Promise<void> {
      for (const leaseId of leases) {
        try {
          await backend.releaseUnit(leaseId);
        } catch (error) {
          console.error(`adversarial cleanup release failed: ${String(error)}`);
        }
      }
      for (const leaseId of leases) {
        try {
          await backend.removeWorkspaceTree(leaseId);
        } catch (error) {
          console.error(`adversarial cleanup workspace failed: ${String(error)}`);
        }
      }
    },
  };
}
