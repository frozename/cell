import type { CommandResult, WorkspaceSlotConfig } from "@cell/backends";
import type { Resources } from "@cell/contract";

import { mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getgid, getuid } from "node:process";

import { LinuxContainerBackend } from "#linux-backend";

import { userSystemctl } from "./host-evidence.js";

/**
 * The real-Podman side of the adversarial set: one rootless backend rooted where the other
 * linux-real suites root theirs (so the image and storage are shared), a unit lifecycle, and
 * the few host-side observations the criteria need.
 */

export const image =
  "docker.io/library/redis@sha256:6b645a37f49b0546582468706b32e71a8b7fbb5ba4583d0f9e27a8004716b738";

export const root = join(tmpdir(), "cell-podman-integration");

export type UnitKind = "check" | "build" | "terminal" | "scratch";

export interface AdversarialHarnessOptions {
  /** Defaults to the shared `root`. A workspace root must lie below it. */
  readonly stateRoot?: string;
  readonly podmanPath?: string;
  readonly workspaceRoot?: string;
  readonly workspaceSlots?: readonly WorkspaceSlotConfig[];
  /** A systemd slice to create the units in. The harness starts it first and stops it last. */
  readonly evidenceSlice?: string;
  /** Drives the evidence slice instead of the host's own command. */
  readonly systemctl?: string;
  /** Fixed, path-free name of the harness, the only identifier its failures may carry. */
  readonly label?: string;
}

export interface AdversarialHarness {
  /** Create the directories and container configuration the backend needs. */
  prepare(): Promise<void>;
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
  stateRoot: string,
  workspaces: string,
  { podmanPath, workspaceSlots, evidenceSlice }: AdversarialHarnessOptions,
): LinuxContainerBackend {
  const identity = serviceIdentity();
  return new LinuxContainerBackend({
    root: stateRoot,
    workspaceRoot: workspaces,
    dependencyRoot: join(stateRoot, "dependencies"),
    imageAllowlist: [image],
    podmanPath: podmanPath ?? "/usr/bin/podman",
    home: join(stateRoot, "podman", "home"),
    configHome: join(stateRoot, "podman", "config"),
    containersConfig: join(stateRoot, "podman", "containers.conf"),
    serviceUid: identity.uid,
    serviceGid: identity.gid,
    identityProvider: (): { readonly uid: number; readonly gid: number } => identity,
    envAllowlist: [],
    ...(workspaceSlots === undefined ? {} : { workspaceSlots }),
    ...(evidenceSlice === undefined ? {} : { cgroupParentSlice: evidenceSlice }),
  });
}

// Errors thrown here escape the failure summary and reach test output verbatim, and the
// underlying ones carry workspace roots, uids and podman stderr. Only fixed text leaves.
export function createHarness(options: AdversarialHarnessOptions = {}): AdversarialHarness {
  const stateRoot = options.stateRoot ?? root;
  const workspaces = options.workspaceRoot ?? join(stateRoot, "workspaces");
  const backend = makeBackend(stateRoot, workspaces, options);
  const label = options.label ?? "default";
  const leases = new Set<string>();
  const { evidenceSlice } = options;
  const command = options.systemctl === undefined ? {} : { systemctl: options.systemctl };
  let stopSlice = false;
  let invocations = 0;
  return {
    async prepare(): Promise<void> {
      try {
        await mkdir(workspaces, { recursive: true });
        await mkdir(join(stateRoot, "dependencies"), { recursive: true });
        await mkdir(join(stateRoot, "podman", "home"), { recursive: true });
        await mkdir(join(stateRoot, "podman", "config"), { recursive: true });
        await writeFile(
          join(stateRoot, "podman", "containers.conf"),
          '[engine]\ncgroup_manager = "systemd"\n',
        );
      } catch {
        throw new Error(`workspace prepare failed (${label})`);
      }
      if (evidenceSlice !== undefined) {
        // Marked first: a start that fails or gives no answer in time may still have taken effect.
        stopSlice = true;
        await userSystemctl("start", evidenceSlice, serviceIdentity().uid, command);
      }
    },
    async start(leaseId, kind, limits): Promise<void> {
      try {
        await backend.createUnit({ leaseId, kind, limits, image });
        leases.add(leaseId);
        await backend.startUnit(leaseId);
      } catch {
        throw new Error(`unit start failed (${leaseId})`);
      }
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
      if (evidenceSlice !== undefined && stopSlice) {
        try {
          await userSystemctl("stop", evidenceSlice, serviceIdentity().uid, command);
        } catch {
          failures.push(new Error("evidence slice stop failed"));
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
