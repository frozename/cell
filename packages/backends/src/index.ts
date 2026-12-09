import type { IsolationBackend } from "@cell/executor";

import type { LinuxBackendOptions } from "./linux/index.js";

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
export function backendsForPlatform(
  platform: string,
  linuxOptions?: LinuxBackendOptions,
): readonly IsolationBackend[] {
  switch (platform) {
    case "darwin": {
      return darwinBackends();
    }
    case "linux": {
      const { imageAllowlist = [], envAllowlist = [], ...options } = linuxOptions ?? {};
      return linuxBackends(imageAllowlist, envAllowlist, options);
    }
    default: {
      return [];
    }
  }
}

export function hostBackends(linuxOptions?: LinuxBackendOptions): readonly IsolationBackend[] {
  return backendsForPlatform(process.platform, linuxOptions);
}
