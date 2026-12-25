import type { ClientGrant, DataExchangeReply } from "@cell/sdk";

import { SyncApplyRequestSchema, SyncPlanRequestSchema } from "@cell/contract";
import { createExchangeConnect, prepareArchive } from "@cell/sdk";

import type { NodeConformanceHandle } from "./node-types.js";
import type { ConformanceViolation } from "./types.js";

import { completionFault, errorFault, type NodeCase, sendHeader, withLease } from "./node-wire.js";

const group = "node.rc";

/** Applies an empty tree, which makes the workspace ready for one exec. */
async function syncEmpty({ exchange }: NodeConformanceHandle, grant: ClientGrant): Promise<void> {
  const data = await createExchangeConnect(exchange)(grant);
  const { execToken } = grant;
  const { planId } = await data.syncPlan(
    SyncPlanRequestSchema.parse({ verb: "sync-plan", execToken, args: { manifest: [] } }),
  );
  const archive = prepareArchive([]);
  await data.syncApply(
    SyncApplyRequestSchema.parse({
      verb: "sync-apply",
      execToken,
      args: { planId, bytes: archive.bytes },
    }),
    archive.stream(),
  );
}

function execExit(
  node: NodeConformanceHandle,
  { execToken, limits }: ClientGrant,
  rc: number,
  extraArgs: Readonly<Record<string, unknown>> = {},
): Promise<DataExchangeReply> {
  return sendHeader(node.exchange, "exec", {
    verb: "exec",
    execToken,
    args: {
      execId: crypto.randomUUID(),
      argv: ["/bin/sh", "-c", `exit ${String(rc)}`],
      cwd: ".",
      env: {},
      timeoutS: limits.timeoutS,
      outputMaxBytes: limits.outputMaxBytes,
      stdin: null,
      ...extraArgs,
    },
  });
}

/** Section 4.4: how an exec that completed, or failed before its child started, ends. */
export function checkRcGrammar(node: NodeConformanceHandle): Promise<ConformanceViolation[]> {
  return withLease(node, group, (grant) => {
    const completes = (name: string, rc: number): NodeCase => ({
      check: `${group}.${name}`,
      run: async (): Promise<string | undefined> => {
        await syncEmpty(node, grant);
        return completionFault(await execExit(node, grant, rc), rc);
      },
    });
    return [
      {
        check: `${group}.error-arguments`,
        run: async () => errorFault(await execExit(node, grant, 0, { unknown: true }), "reject"),
      },
      {
        check: `${group}.error-unready`,
        run: async (): Promise<string | undefined> => {
          const reply = await execExit(node, grant, 0);
          // Section 4 lets a node provide a ready workspace at grant, so a completion conforms too.
          return completionFault(reply, 0) === undefined
            ? undefined
            : errorFault(reply, "unavailable");
        },
      },
      completes("exit-zero", 0),
      completes("exit-nonzero", 2),
    ];
  });
}
