import type { IsolationBackend } from "@cell/executor";

import { darwinBackends } from "./darwin/index.js";
import { linuxBackends } from "./linux/index.js";

export {
  type CommandRequest,
  type CommandResult,
  type CreateUnitArgs,
  type LinuxBackendOptions,
  LinuxContainerBackend,
  type SpawnInArgs,
} from "./linux/index.js";

/** The backends a host of this platform can offer. Unknown platforms offer none. */
export function backendsForPlatform(platform: string): readonly IsolationBackend[] {
  switch (platform) {
    case "darwin": {
      return darwinBackends();
    }
    case "linux": {
      return linuxBackends();
    }
    default: {
      return [];
    }
  }
}

export function hostBackends(): readonly IsolationBackend[] {
  return backendsForPlatform(process.platform);
}
