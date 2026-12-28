import type { IsolationBackend } from "@cell/executor";

import { readEnv, resolveRoot } from "@cell/executor";
import { join } from "node:path";
import { getgid, getuid } from "node:process";

import type { LinuxBackendOptions } from "./types.js";

import { LinuxContainerBackend } from "./backend.js";
import "./helper-entry.js";

export { BackendConfigError, type BackendConfigErrorCode } from "./backend-config-error.js";
export type { LinuxBackendInternals } from "./backend-internals.js";
export { LinuxContainerBackend } from "./backend.js";
export { ContainerLifecycle } from "./container.js";
export { runDependencyHelper } from "./dependency-helper-process.js";
export { dependencyHelperMain } from "./dependency-helper.js";
export type {
  DependencyFetcher,
  DependencyFetchOutcome,
  DependencyFetchRequest,
} from "./dependency-preparer.js";
export type {
  DependencyRemovalClaim,
  DependencyResidueReport,
  DependencyResidueSweep,
  LinuxDependencyRetention,
  UnrecordedDependencyEntry,
} from "./dependency-retention.js";
export { isAllowedCommandEnvironment, isHostAffectingEnvironmentKey } from "./environment.js";
export { FETCH_UNIT_PREFIX, fetchUnitName, podmanFetchArgv } from "./fetch-argv.js";
export {
  FETCH_DRIVER_SCRATCH_UNPROVEN,
  FETCH_DRIVER_START_FAILED,
  FETCH_SCRATCH_FILE,
  fetchBunfig,
  fetchDriverSource,
  fetchScratchExpectations,
} from "./fetch-driver.js";
export {
  type FetchLease,
  FetchUnit,
  type OrphanFetchRemoval,
  type OrphanFetchRemovalResult,
  removeDependencyFetchContainer,
  sweepDependencyFetchContainers,
} from "./fetch-unit.js";
export { createHelperLauncher, type HelperRuntime } from "./helper-launcher.js";
export { dispatchCellHelper } from "./helper-wiring.js";
export { leaseMountsReason, probeMountsReason } from "./paths.js";
export { podmanCreateArgv } from "./podman-dialect.js";
export { runPodmanProcess } from "./process.js";
export type {
  CommandRequest,
  CommandResult,
  StreamCommandRequest,
  StreamingCommandResult,
} from "./process.js";
export { registryProxyPlan } from "./registry-proxy-request.js";
export {
  type RegistryProxy,
  type RegistryProxyOptions,
  type RegistryProxyStats,
  startRegistryProxy,
} from "./registry-proxy.js";
export { SCRATCH_CHECK_NAME, scratchCheckArgv, scratchCheckReason } from "./scratch-check.js";
export {
  createSlotQuotaReader,
  defaultStorageProber,
  mountHasProjectQuota,
  parseLsattrProjectLine,
  readSlotProjectAttrs,
  readSlotProjectQuota,
  SLOT_QUOTA_REQUIRED_DETAIL,
  type SlotProjectAttrs,
  type SlotProjectQuota,
  STORAGE_ISOLATION_REQUIRED_DETAIL,
  storageLimitStatus,
  type StorageProber,
} from "./storage-limit.js";
export { LeaseTeardown } from "./teardown.js";
export {
  createSandboxTmpfsVolumes,
  removeSandboxTmpfsVolumes,
  sandboxTmpfsVolumes,
  sandboxVolumeUnit,
  sweepOrphanSandboxVolumes,
  tmpfsVolumeCreateArgv,
  type VolumeSweepResult,
} from "./tmpfs-volumes.js";
export type {
  CreateUnitArgs,
  DependencyCaps,
  InvocationStopResult,
  LinuxBackendOptions,
  LinuxBackendProbe,
  LinuxHelperEntry,
  OciRuntime,
  SpawnInArgs,
  StorageIsolation,
  StorageLimitStatus,
  WorkspaceSlotConfig,
  WorkspaceSlotEntry,
} from "./types.js";
export { safeLeaseName } from "./validation.js";

export type LinuxBackendConfiguration = Partial<
  Omit<LinuxBackendOptions, "imageAllowlist" | "envAllowlist">
> &
  Pick<LinuxBackendOptions, "imageAllowlist" | "envAllowlist">;

/** Backend exposed by the Linux platform dispatch. */
export function linuxBackends(options: LinuxBackendConfiguration): readonly IsolationBackend[] {
  const root = options.root ?? readEnv("CELL_ROOT") ?? resolveRoot();
  const identityProvider = (): { readonly uid: number; readonly gid: number } => {
    const uid = getuid?.();
    const gid = getgid?.();
    if (uid === undefined || gid === undefined)
      throw new Error("Linux service identity is unavailable");
    return { uid, gid };
  };
  const serviceIdentity = identityProvider();
  return [
    new LinuxContainerBackend({
      ...options,
      root,
      workspaceRoot: options.workspaceRoot ?? join(root, "workspaces"),
      dependencyRoot: options.dependencyRoot ?? join(root, "dependencies"),
      dependencyCacheRoot: options.dependencyCacheRoot ?? join(root, "dependency-cache"),
      podmanPath: options.podmanPath ?? "/usr/bin/podman",
      home: options.home ?? join(root, "podman", "home"),
      configHome: options.configHome ?? join(root, "podman", "config"),
      containersConfig: options.containersConfig ?? join(root, "podman", "containers.conf"),
      serviceUid: options.serviceUid ?? serviceIdentity.uid,
      serviceGid: options.serviceGid ?? serviceIdentity.gid,
      identityProvider: options.identityProvider ?? identityProvider,
    }),
  ];
}
