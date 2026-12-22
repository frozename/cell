import { resolveRoot } from "@cell/executor";
import { randomUUID } from "node:crypto";
import { isAbsolute, join } from "node:path";

import type { LinuxBackendOptions, StorageIsolation, WorkspaceSlotConfig } from "./types.js";

import { BackendConfigError } from "./backend-config-error.js";
import { isHostAffectingEnvironmentKey } from "./environment.js";
import {
  createHelperLauncher,
  type HelperLauncher,
  type HelperRuntime,
} from "./helper-launcher.js";
import { confinedPath, isSystemdSliceName, safeVolumeSource } from "./validation.js";
import { parseWorkspaceSlots } from "./workspace-slots.js";

export const TIMEOUT_MS = { management: 30_000, workspaceInspection: 60_000 };

const STORAGE_ISOLATION_VALUES: ReadonlySet<string> = new Set(["report", "required"]);

function storageIsolationOption(option: StorageIsolation | undefined): StorageIsolation {
  const requested = option ?? "report";
  if (!STORAGE_ISOLATION_VALUES.has(requested))
    throw new BackendConfigError("INVALID_OPTION", "storage isolation must be report or required");
  return requested;
}

export interface BackendSettings {
  readonly root: string;
  readonly workspaceRoot: string;
  readonly dependencyRoot: string;
  readonly images: ReadonlySet<string>;
  readonly podmanPath: string;
  readonly childEnvironment: Readonly<Record<string, string>>;
  readonly serviceUid: number;
  readonly serviceGid: number;
  readonly identityProvider: () => { readonly uid: number; readonly gid: number };
  readonly envAllowlist: ReadonlySet<string>;
  readonly cgroupParentSlice: string | undefined;
  readonly idSource: () => string;
  readonly probeInfoTimeoutMs: number;
  readonly workspaceStagingTimeoutMs: number;
  readonly workspaceInspectionTimeoutMs: number;
  readonly storageIsolation: StorageIsolation;
  readonly workspaceSlots: readonly (string | WorkspaceSlotConfig)[] | undefined;
  readonly storageRoot: string;
  readonly runRoot: string;
  readonly execEnvDir: string;
  readonly helperLauncher: HelperLauncher;
}

export function resolveBackendSettings(
  options: LinuxBackendOptions,
  helperRuntime: HelperRuntime | undefined,
): BackendSettings {
  const root = options.root ?? resolveRoot();
  if (!isAbsolute(root))
    throw new BackendConfigError("INVALID_OPTION", "state root must be absolute");
  if (
    ![
      options.workspaceRoot,
      options.dependencyRoot,
      options.home,
      options.configHome,
      options.containersConfig,
    ].every(isAbsolute)
  ) {
    throw new BackendConfigError("INVALID_OPTION", "backend roots must be absolute");
  }
  if (!confinedPath(options.workspaceRoot, root) || !safeVolumeSource(options.dependencyRoot))
    throw new BackendConfigError(
      "INVALID_OPTION",
      "workspace and dependency roots must be safe volume sources",
    );
  if (
    ![options.home, options.configHome, options.containersConfig].every((path) =>
      confinedPath(path, root),
    )
  )
    throw new BackendConfigError(
      "INVALID_OPTION",
      "Podman configuration paths must be beneath the state root",
    );
  if (!isAbsolute(options.podmanPath))
    throw new BackendConfigError("INVALID_OPTION", "Podman path must be absolute");
  const helperLauncher = createHelperLauncher(
    options.helperEntry,
    options.serviceUid,
    helperRuntime,
  );
  if (options.cgroupParentSlice !== undefined && !isSystemdSliceName(options.cgroupParentSlice))
    throw new BackendConfigError("INVALID_OPTION", "cgroup parent must be a systemd slice name");
  const storageIsolation = storageIsolationOption(options.storageIsolation);
  // A bad pool fails at construction; WorkspaceSlots parses the raw pool again because it owns
  // the directory layout and the per-lease binding record.
  if (options.workspaceSlots !== undefined) parseWorkspaceSlots(options.workspaceSlots);
  const serviceIdentity = options.identityProvider();
  const serviceUid = new Intl.NumberFormat("en-US", {
    useGrouping: false,
    maximumFractionDigits: 0,
  }).format(serviceIdentity.uid);
  const childEnvironment = {
    HOME: options.home,
    XDG_CONFIG_HOME: options.configHome,
    CONTAINERS_CONF: options.containersConfig,
    PATH: "/usr/bin:/bin",
    XDG_RUNTIME_DIR: `/run/user/${serviceUid}`,
    DBUS_SESSION_BUS_ADDRESS: `unix:path=/run/user/${serviceUid}/bus`,
  };
  const envAllowlist = new Set(options.envAllowlist);
  if (
    options.envAllowlist.some(
      (key) => !/^[A-Za-z_][A-Za-z0-9_]*$/.test(key) || isHostAffectingEnvironmentKey(key),
    )
  )
    throw new BackendConfigError("INVALID_OPTION", "invalid command environment allowlist");
  const probeInfoTimeoutMs = options.probeInfoTimeoutMs ?? TIMEOUT_MS.management;
  const workspaceStagingTimeoutMs = options.workspaceStagingTimeoutMs ?? TIMEOUT_MS.management;
  const workspaceInspectionTimeoutMs =
    options.workspaceInspectionTimeoutMs ?? TIMEOUT_MS.workspaceInspection;
  if (!Number.isSafeInteger(workspaceStagingTimeoutMs) || workspaceStagingTimeoutMs <= 0)
    throw new BackendConfigError(
      "INVALID_OPTION",
      "workspace staging deadline must be a positive integer",
    );
  if (!Number.isSafeInteger(workspaceInspectionTimeoutMs) || workspaceInspectionTimeoutMs <= 0)
    throw new BackendConfigError(
      "INVALID_OPTION",
      "workspace inspection deadline must be a positive integer",
    );
  const storageRoot = join(root, "podman", "root");
  const runRoot = `/run/user/${serviceUid}/cell-podman`;
  const execEnvDir = join(root, "exec-env");
  if (runRoot.length > 50)
    throw new BackendConfigError("INVALID_OPTION", "Podman runroot exceeds the 50 character limit");
  return {
    root,
    workspaceRoot: options.workspaceRoot,
    dependencyRoot: options.dependencyRoot,
    images: new Set(options.imageAllowlist),
    podmanPath: options.podmanPath,
    childEnvironment,
    serviceUid: options.serviceUid,
    serviceGid: options.serviceGid,
    identityProvider: options.identityProvider,
    envAllowlist,
    cgroupParentSlice: options.cgroupParentSlice,
    idSource: options.idSource ?? randomUUID,
    probeInfoTimeoutMs,
    workspaceStagingTimeoutMs,
    workspaceInspectionTimeoutMs,
    storageIsolation,
    workspaceSlots: options.workspaceSlots,
    storageRoot,
    runRoot,
    execEnvDir,
    helperLauncher,
  };
}
