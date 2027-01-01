import {
  type DataPlaneVerb,
  decodeExecToken,
  type ExportPlanFile,
  ExportPlanRequestSchema,
  type ExportPlanResponse,
  ExportPlanResponseSchema,
  ExportReadRequestSchema,
  ExportReadResponseSchema,
} from "@cell/contract";
import { KeyedMap } from "@cell/contract/untrusted";
import { createHash } from "node:crypto";

import { type ClientExportRead, DeferError } from "./client-api.js";
import { framed, type SshReply, structured } from "./client-ssh-reply.js";
import { exportMembers } from "./export-reply.js";
import { parseHello } from "./wire.js";

type Send = (request: {
  verb: DataPlaneVerb;
  execToken: string;
  args: unknown;
}) => Promise<SshReply>;

const exportVerbNames = ["export-plan", "export-read"] as const;

/**
 * Sandbox contract v1 §10: the export verbs are usable only when the node's `hello` advertises
 * both and the lease's signed exec claims carry both. Neither side alone is a grant.
 */
export function exportVerbsAvailable(
  advertised: readonly DataPlaneVerb[],
  granted: readonly DataPlaneVerb[],
): boolean {
  return exportVerbNames.every((verb) => advertised.includes(verb) && granted.includes(verb));
}

function checkedExport<T extends { execToken: string }>(
  schema: { parse(value: unknown): T },
  input: unknown,
  advertised: readonly DataPlaneVerb[] | undefined,
): T {
  let request: T;
  try {
    request = schema.parse(input);
  } catch {
    throw new DeferError("client_error");
  }
  const granted = decodeExecToken(request.execToken)?.verbs ?? [];
  if (!exportVerbsAvailable(advertised ?? [], granted)) throw new DeferError("client_error");
  return request;
}

function advertisedVerbs(line: string): readonly DataPlaneVerb[] | undefined {
  try {
    return parseHello(line).verbs;
  } catch {
    // The caller classifies the hello itself; a hello it would refuse advertises nothing here.
    return undefined;
  }
}

/** The export half of a data transport, gated on the session's last `hello` and on the claims. */
export function exportSession(send: Send): {
  hello(line: string | undefined): void;
  invalidate(): void;
  exportPlan(input: unknown): Promise<ExportPlanResponse>;
  exportRead(input: unknown): Promise<ClientExportRead>;
} {
  let advertised: readonly DataPlaneVerb[] | undefined;
  // §10.1: any exec after a plan invalidates it, so only a plan with no exec since may be read.
  let planned: ReadonlyMap<string, ExportPlanFile> | undefined;
  // An exec that starts while a plan is in flight invalidates that plan too.
  let execs = 0;
  return {
    hello(line): void {
      // A hello that fails leaves the session with no advertised verbs, not the earlier ones.
      advertised = line === undefined ? undefined : advertisedVerbs(line);
    },
    invalidate(): void {
      execs++;
      planned = undefined;
    },
    async exportPlan(input): Promise<ExportPlanResponse> {
      const request = checkedExport(ExportPlanRequestSchema, input, advertised);
      planned = undefined;
      const before = execs;
      const result = structured(await send(request), ExportPlanResponseSchema);
      if (execs === before) planned = new KeyedMap(result.files.map((file) => [file.path, file]));
      return result;
    },
    async exportRead(input): Promise<ClientExportRead> {
      const request = checkedExport(ExportReadRequestSchema, input, advertised);
      const plan = planned;
      if (plan === undefined || !request.args.paths.every((path) => plan.has(path)))
        throw new DeferError("client_error");
      const { line, body } = framed(await send(request), ExportReadResponseSchema);
      if (
        body.length !== line.bytes ||
        createHash("sha256").update(body).digest("hex") !== line.sha256
      )
        throw new DeferError("transport");
      return { ...line, body, members: await exportMembers(body, request.args.paths, plan) };
    },
  };
}
