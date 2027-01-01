import {
  type DataPlaneVerb,
  type ExportOutputs,
  ExportPlanRequestSchema,
  type ExportPlanResponse,
  ExportPlanResponseSchema,
  ExportReadRequestSchema,
} from "@cell/contract";

import { type ClientExportRead, DeferError, type RunClientDependencies } from "./client-api.js";
import { exportVerbsAvailable } from "./client-export.js";

type DataClient = Awaited<ReturnType<RunClientDependencies["connect"]>>;
type ExecOutput = { readonly stdout: string; readonly stderr: string };
type ExportStep = {
  readonly data: DataClient;
  readonly token: () => string;
  readonly outputs: ExportOutputs;
  /** Rejects when the run is told to stop, so a long read does not hold the lease past it. */
  readonly interrupted: Promise<never>;
};

/** What an opted-in run exported: the plan, and the verified read of it unless it planned nothing. */
export type RunClientExport = {
  readonly plan: ExportPlanResponse;
  readonly read: ClientExportRead | undefined;
};

/** Checked before sync, so a run that cannot export defers without executing anything. */
export function requireExportVerbs(
  deps: RunClientDependencies,
  advertised: readonly DataPlaneVerb[],
  granted: readonly DataPlaneVerb[],
): void {
  if (deps.export !== undefined && !exportVerbsAvailable(advertised, granted))
    throw new DeferError("client_error");
}

async function planAndRead({ data, token, outputs }: ExportStep): Promise<RunClientExport> {
  const reply = await data.exportPlan(
    ExportPlanRequestSchema.parse({ verb: "export-plan", execToken: token(), args: {} }),
  );
  const plan = ExportPlanResponseSchema.parse(reply);
  // The plan is in ascending path order, which is the order a selection must have.
  const paths = plan.files.map(({ path }) => path);
  // Section 10.2 plans only declared paths, so a node that names another one fails verification.
  if (paths.some((path) => !outputs.paths.includes(path))) throw new DeferError("transport");
  // Section 10.3 requires a non-empty selection, so a plan that found nothing has nothing to read.
  if (paths.length === 0) return { plan, read: undefined };
  const read = await data.exportRead(
    ExportReadRequestSchema.parse({ verb: "export-read", execToken: token(), args: { paths } }),
  );
  return { plan, read };
}

/**
 * Section 10.1: any exec invalidates a plan, so the read follows the plan with nothing between
 * them. A failure defers with the exec output, as an exec transport failure does, and keeps the
 * node's refusal code for `RunClientOutcome.deferRefusal`. A plan naming an undeclared path is
 * `transport`, and a SIGTERM during the step defers with `client_error` without waiting for it.
 */
export async function exportResults(
  step: ExportStep,
  output: ExecOutput,
): Promise<RunClientExport> {
  const work = planAndRead(step);
  // An interrupted step abandons the pending reply, whose later failure then has no reader.
  work.catch(() => undefined);
  try {
    return await Promise.race([work, step.interrupted]);
  } catch (error: unknown) {
    const typed = error instanceof DeferError ? error : new DeferError("transport");
    throw new DeferError(typed.reason, output, typed.refusal);
  }
}
