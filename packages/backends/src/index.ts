import type { IsolationBackend } from "@cell/executor";

import type { LinuxBackendConfiguration } from "./linux/index.js";

import { darwinBackends } from "./darwin/index.js";
import { linuxBackends } from "./linux/index.js";

export {
  BackendConfigError,
  type BackendConfigErrorCode,
  type CommandRequest,
  type CommandResult,
  type CreateUnitArgs,
  type DependencyCaps,
  type DependencyFetcher,
  type DependencyFetchOutcome,
  type DependencyFetchRequest,
  type DependencyRemovalClaim,
  type DependencyResidueReport,
  type DependencyResidueSweep,
  type LinuxBackendConfiguration,
  type LinuxBackendOptions,
  type LinuxBackendProbe,
  type LinuxDependencyRetention,
  type LinuxHelperEntry,
  type OciRuntime,
  type SlotProjectAttrs,
  type SlotProjectQuota,
  type SpawnInArgs,
  type StorageIsolation,
  type StorageLimitStatus,
  type StorageProber,
  type StreamCommandRequest,
  type StreamingCommandResult,
  type UnrecordedDependencyEntry,
  type WorkspaceSlotConfig,
  type WorkspaceSlotEntry,
} from "./linux/index.js";
export { protectedComponent } from "./linux/workspace-source.js";

/** The backends a host of this platform can offer. Unknown platforms offer none. */
export function backendsForPlatform(
  platform: string,
  linuxOptions: LinuxBackendConfiguration,
): readonly IsolationBackend[] {
  switch (platform) {
    case "darwin": {
      return darwinBackends();
    }
    case "linux": {
      return linuxBackends(linuxOptions);
    }
    default: {
      return [];
    }
  }
}

export function hostBackends(linuxOptions: LinuxBackendConfiguration): readonly IsolationBackend[] {
  return backendsForPlatform(process.platform, linuxOptions);
}
