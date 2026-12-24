import type { DataPlaneVerbHandlers } from "../data-plane/types.js";
import type { LeaseEvent } from "../lease-schema.js";
import type { LeaseStore } from "../lease-store.js";
import type { NodeServiceDependencies } from "./types.js";

import { errors } from "../data-plane/result.js";
import { createGcHandler } from "../workspace-gc.js";
import { resolveLeaseBackend, type RuntimeRegistry } from "./runtime-registry.js";

export function createHandlers(
  deps: NodeServiceDependencies,
  store: LeaseStore,
  registry: RuntimeRegistry,
  onEvent: (event: LeaseEvent) => void,
  reclaimProofs: boolean,
): DataPlaneVerbHandlers {
  return {
    structured: createGcHandler(
      {
        store,
        resolveBackend: (lease) => resolveLeaseBackend(deps, lease),
        policy: deps.workspaceRetention,
        reclaimProofs,
        onEvent,
      },
      async (request, context) => {
        const runtime = registry.get(context.lease.id);
        if (runtime === undefined) return { ok: false, error: errors.backend };
        if (request.verb === "sync-plan") return await runtime.syncPlan(request.args.manifest);
        if (request.verb === "sync-apply") {
          return await runtime.syncApplyOwnedArchive({ ...request.args, archive: request.archive });
        }
        if (request.verb === "prepare") return await runtime.prepare(request.args);
        if (request.verb === "git-in")
          return await runtime.gitIn({ head: request.args.head, body: request.body });
        return { ok: false, error: errors.implementation };
      },
    ),
    async signal({ execId, sig }, { lease }): ReturnType<DataPlaneVerbHandlers["signal"]> {
      const runtime = registry.get(lease.id);
      if (runtime === undefined) return { ok: false, error: errors.backend };
      return await runtime.signal(execId, sig);
    },
    async exec(
      { args },
      { lease, stdout, stderr, signal, phases },
    ): ReturnType<DataPlaneVerbHandlers["exec"]> {
      const runtime = registry.get(lease.id);
      if (runtime === undefined) return { ok: false, error: errors.backend, outputLimited: false };
      const completed = await runtime.exec({
        args: {
          ...args,
          stdin: args.stdin === null ? null : Buffer.from(args.stdin).toString("base64"),
        },
        stdout,
        stderr,
        signal,
        ...(phases === undefined ? {} : { phases }),
      });
      const { outputLimited } = completed;
      return completed.ok
        ? { ok: true, reply: completed.result, outputLimited }
        : { ok: false, error: completed.error, outputLimited };
    },
  };
}
