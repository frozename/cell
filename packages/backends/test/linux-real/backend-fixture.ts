import type { LinuxBackendOptions } from "@cell/backends";

import { mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getgid, getuid } from "node:process";

import { LinuxContainerBackend } from "#linux-backend";

import { realPodmanGate, realPodmanTest } from "./preflight.js";

export const image =
  "docker.io/library/redis@sha256:6b645a37f49b0546582468706b32e71a8b7fbb5ba4583d0f9e27a8004716b738";
export const limits = { memGiB: 1, cpuPct: 100, pids: 64, timeoutS: 2, outputMaxBytes: 128 };
export const root = join(tmpdir(), "cell-podman-integration");
export const workspaceRoot = join(root, "workspaces");
const dependencyRoot = join(root, "dependencies");
const storageRoot = join(root, "podman", "root");

type LeaseKind = "check" | "build" | "terminal" | "scratch";

interface BackendFixture {
  readonly backend: LinuxContainerBackend;
  readonly leases: Set<string>;
  readonly test: ReturnType<typeof realPodmanTest>;
  readonly setup: () => Promise<void>;
  readonly cleanup: () => Promise<void>;
  readonly startLease: (leaseId: string, kind: LeaseKind) => Promise<void>;
}

export async function createBackendFixture(
  options: Pick<
    LinuxBackendOptions,
    | "execSignals"
    | "dependencyCacheRoot"
    | "gitImport"
    | "seccompProfiles"
    | "ociRuntime"
    | "invocationMemoryPeak"
  > &
    Partial<Pick<LinuxBackendOptions, "imageAllowlist" | "podmanPath">> = {},
): Promise<BackendFixture> {
  const ready = await realPodmanGate();
  const test = realPodmanTest(ready);
  const identity = serviceIdentity();
  const backend = new LinuxContainerBackend({
    root,
    workspaceRoot,
    dependencyRoot,
    podmanPath: "/usr/bin/podman",
    home: join(root, "podman", "home"),
    configHome: join(root, "podman", "config"),
    containersConfig: join(root, "podman", "containers.conf"),
    serviceUid: identity.uid,
    serviceGid: identity.gid,
    identityProvider: (): { readonly uid: number; readonly gid: number } => identity,
    // An explicitly empty env allowlist is a valid deny-all policy, not an unconfigured backend.
    envAllowlist: ["CI"],
    ...options,
    imageAllowlist: options.imageAllowlist ?? [image],
  });
  const leases = new Set<string>();

  return {
    backend,
    leases,
    test,
    async setup(): Promise<void> {
      if (!ready) return;
      await mkdir(workspaceRoot, { recursive: true });
      await mkdir(dependencyRoot, { recursive: true });
      await mkdir(join(root, "podman", "home"), { recursive: true });
      await mkdir(join(root, "podman", "config"), { recursive: true });
      await writeFile(
        join(root, "podman", "containers.conf"),
        '[engine]\ncgroup_manager = "systemd"\n',
      );
      const probe = await backend.probe();
      if (!probe.available) throw new Error(probe.detail);
    },
    async cleanup(): Promise<void> {
      if (!ready) return;
      for (const leaseId of leases) {
        try {
          await backend.releaseUnit(leaseId);
        } catch (error) {
          reportCleanupFailure(`release ${leaseId}`, error);
        }
      }
      for (const leaseId of leases) {
        try {
          await backend.removeWorkspaceTree(leaseId);
        } catch (error) {
          reportCleanupFailure(`workspace ${leaseId}`, error);
        }
      }
    },
    async startLease(leaseId: string, kind: LeaseKind): Promise<void> {
      leases.add(leaseId);
      await backend.createUnit({ leaseId, kind, limits, image });
      await backend.startUnit(leaseId);
    },
  };
}

/** An aborted signal kills the command outright, since the caller has stopped waiting for it. */
export async function podman(
  args: readonly string[],
  signal?: AbortSignal,
  podmanPath = "/usr/bin/podman",
): Promise<string> {
  const uid = getuid?.();
  if (uid === undefined) throw new Error("Linux service identity is unavailable");
  const child = Bun.spawn({
    cmd: [
      podmanPath,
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
    ...(signal === undefined ? {} : { signal, killSignal: "SIGKILL" as const }),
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

function serviceIdentity(): { readonly uid: number; readonly gid: number } {
  const uid = getuid?.();
  const gid = getgid?.();
  if (uid === undefined || gid === undefined)
    throw new Error("Linux service identity is unavailable");
  return { uid, gid };
}

function reportCleanupFailure(operation: string, error: unknown): void {
  const detail = error instanceof Error ? error.message : String(error);
  console.error(`Podman integration cleanup ${operation} failed: ${detail}`);
}
