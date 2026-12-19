import type { CommandResult, WorkspaceSlotConfig } from "@cell/backends";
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

export type UnitKind = "check" | "build" | "terminal" | "scratch";

export interface AdversarialHarnessOptions {
  readonly workspaceRoot?: string;
  readonly workspaceSlots?: readonly WorkspaceSlotConfig[];
}

export interface AdversarialHarness {
  /** Create the directories and container configuration the backend needs. */
  prepare(): Promise<void>;
  /** Root whose filesystem holds the lease workspaces. */
  workspaceFilesystemRoot(): string;
  start(leaseId: string, kind: UnitKind, limits: Resources): Promise<void>;
  /** Run a shell script inside the unit and return the backend's result. */
  run(leaseId: string, script: string, limits: Resources): Promise<CommandResult>;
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

function makeBackend(
  workspaces: string,
  workspaceSlots: readonly WorkspaceSlotConfig[] | undefined,
): LinuxContainerBackend {
  const identity = serviceIdentity();
  return new LinuxContainerBackend({
    root,
    workspaceRoot: workspaces,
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
    ...(workspaceSlots === undefined ? {} : { workspaceSlots }),
  });
}

export function createHarness(options: AdversarialHarnessOptions = {}): AdversarialHarness {
  const workspaces = options.workspaceRoot ?? workspaceRoot;
  const backend = makeBackend(workspaces, options.workspaceSlots);
  const leases = new Set<string>();
  let invocations = 0;
  return {
    async prepare(): Promise<void> {
      await mkdir(workspaces, { recursive: true });
      await mkdir(dependencyRoot, { recursive: true });
      await mkdir(join(root, "podman", "home"), { recursive: true });
      await mkdir(join(root, "podman", "config"), { recursive: true });
      await writeFile(
        join(root, "podman", "containers.conf"),
        '[engine]\ncgroup_manager = "systemd"\n',
      );
    },
    workspaceFilesystemRoot: () => workspaces,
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
    async cleanup(): Promise<void> {
      const failures: Error[] = [];
      for (const leaseId of leases) {
        try {
          await backend.releaseUnit(leaseId);
        } catch {
          failures.push(new Error(`release ${leaseId} failed`));
        }
      }
      for (const leaseId of leases) {
        try {
          await backend.removeWorkspaceTree(leaseId);
        } catch {
          failures.push(new Error(`workspace removal ${leaseId} failed`));
        }
      }
      if (failures.length > 0) {
        throw new AggregateError(
          failures,
          `adversarial cleanup failed in ${String(failures.length)} step(s)`,
        );
      }
    },
  };
}
