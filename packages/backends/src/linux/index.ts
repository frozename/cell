import type { IsolationBackend } from "@cell/executor";

import { pendingBackend } from "../pending.js";

/** Rootless podman. */
export function linuxBackends(): readonly IsolationBackend[] {
  return [pendingBackend("linux-container")];
}
