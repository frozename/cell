import { z } from "zod";

import { maxExecTokenLength } from "./claims.js";
import { regularFilePath, sortedPaths } from "./data-plane.js";
import { type DataPlaneErrorCode, DataPlaneErrorCodeSchema } from "./errors.js";
import {
  hasKindExportEligibility,
  NonnegativeInt,
  PositiveInt,
  SandboxClassSchema,
  unique,
} from "./kinds-and-classes.js";
import { linkTarget, unmanagedSourcePath } from "./path-text.js";
import { boundedText } from "./text.js";
import { DataPlaneVerbSchema } from "./verbs.js";

// Sandbox contract v1 §10 (draft, off by default). The verbs are DataPlaneVerb members, but no
// signed exec claim can carry them yet: hasKindVerbs admits them for no kind, so no class can
// grant them today even when it sets export: true.
export const ExportVerbSchema = DataPlaneVerbSchema.extract(["export-plan", "export-read"]);
export type ExportVerb = z.infer<typeof ExportVerbSchema>;

// §10.1 defaults: maxBytes is the existing 512 MiB transfer cap and maxFiles is 1024.
// A declaration may lower either bound but never raise it above these.
export const EXPORT_MAX_BYTES = 536870912;
export const EXPORT_MAX_FILES = 1024;

// §10.1 names the reserved export directory. Declared, planned and selected paths are
// workspace-relative and must resolve inside it.
export const EXPORT_DIRECTORY = ".cell-export";

const sha256Digest = z.string().regex(/^[0-9a-f]{64}$/);
const empty = z.strictObject({});

// Export paths reuse the fs rules: a denied filename or a managed .git/node_modules component
// is not an export path, on top of the workspacePath grammar and the export-directory prefix.
const exportFilePath = regularFilePath
  .refine(unmanagedSourcePath, "Managed path")
  .refine(
    (path: string): boolean => path.startsWith(`${EXPORT_DIRECTORY}/`),
    "Expected a path inside the export directory",
  );
const sortedUniqueExportPaths = z
  .array(exportFilePath)
  .max(EXPORT_MAX_FILES)
  .refine(unique, "Duplicate export path")
  .refine(sortedPaths, "Expected UTF-8 byte order");
const sortedExportPaths = z
  .array(exportFilePath)
  .max(EXPORT_MAX_FILES)
  .refine(sortedPaths, "Expected UTF-8 byte order");

// The draft envelope mirrors the data-plane request shape. It validates the token as an
// unpadded string, like RequestHeaderSchema, because a v1 exec token cannot carry the verbs yet.
function draftRequest<V extends z.ZodLiteral<ExportVerb>, A extends z.ZodType>(
  verb: V,
  args: A,
): z.ZodObject<{ verb: V; execToken: z.ZodString; args: A }> {
  return z.strictObject({ verb, execToken: boundedText(maxExecTokenLength).min(1), args });
}

export type ExportRequest<V extends ExportVerb, Args = Record<string, never>> = z.infer<
  ReturnType<typeof draftRequest<z.ZodLiteral<V>, z.ZodType<Args>>>
>;

export const ExportOutputsSchema = z.strictObject({
  paths: sortedUniqueExportPaths.min(1, "Expected a non-empty declaration"),
  maxBytes: PositiveInt.max(EXPORT_MAX_BYTES).default(EXPORT_MAX_BYTES),
  maxFiles: PositiveInt.max(EXPORT_MAX_FILES).default(EXPORT_MAX_FILES),
});

export const ExportPlanFileSchema = z.strictObject({
  path: exportFilePath,
  sha256: sha256Digest,
  size: NonnegativeInt.max(EXPORT_MAX_BYTES),
});

// Ascending order implies uniqueness, so one check covers both.
const sortedPlanFiles = z
  .array(ExportPlanFileSchema)
  .max(EXPORT_MAX_FILES)
  .refine((files) => sortedPaths(files.map(({ path }) => path)), "Expected UTF-8 byte order");

export const ExportPlanRequestSchema = draftRequest(z.literal("export-plan"), empty);
export const ExportPlanResponseSchema = z
  .strictObject({
    files: sortedPlanFiles,
    totalBytes: NonnegativeInt.max(EXPORT_MAX_BYTES),
    totalFiles: NonnegativeInt,
  })
  .refine(
    ({ files, totalBytes, totalFiles }) =>
      totalFiles === files.length &&
      totalBytes === files.reduce((total, { size }) => total + size, 0),
    "Totals must match the planned files",
  );

export const ExportReadRequestSchema = draftRequest(
  z.literal("export-read"),
  z.strictObject({
    paths: sortedExportPaths.min(1, "Expected a non-empty selection"),
  }),
);
export const ExportReadResponseSchema = z.strictObject({
  bytes: NonnegativeInt.max(EXPORT_MAX_BYTES),
  sha256: sha256Digest,
});

/**
 * §10.4 refusal conditions, grouped by shared code as §10.4 states. The plan's `ExportTooLarge` is
 * not a wire code: it is the `over-cap` condition, which maps to `quota`.
 */
export const ExportRefusalConditionSchema = z.enum([
  "over-cap",
  "undeclared-path",
  "symlink-escape",
  "hardlink",
  "credential-content",
  "lease-expired",
  "lease-preempted",
  "verb-not-granted",
  "verb-not-implemented",
  "busy",
]);
export type ExportRefusalCondition = z.infer<typeof ExportRefusalConditionSchema>;

/** §10.4 maps every refusal to an existing code of the closed §4.7 vocabulary. */
export const EXPORT_REFUSAL_CODES = {
  "over-cap": "quota",
  "undeclared-path": "reject",
  "symlink-escape": "reject",
  hardlink: "reject",
  "credential-content": "reject",
  "lease-expired": "lease_invalid",
  "lease-preempted": "preempted",
  "verb-not-granted": "reject",
  "verb-not-implemented": "unavailable",
  busy: "unavailable",
} as const satisfies Record<ExportRefusalCondition, DataPlaneErrorCode>;

export const ExportRefusalSchema = z
  .strictObject({
    condition: ExportRefusalConditionSchema,
    code: DataPlaneErrorCodeSchema,
  })
  .refine(
    (value) => EXPORT_REFUSAL_CODES[value.condition] === value.code,
    "Refusal condition does not map to its named code",
  );

/** The acceptance cases of §10.5, pinned as corpus scenarios. */
export const ExportScenarioNameSchema = z.enum([
  "undeclared-path",
  "size-cap",
  "count-cap",
  "hardlink",
  "symlink-escape",
  "digest-match",
  "lease-expired",
  "verb-not-granted",
]);
export type ExportScenarioName = z.infer<typeof ExportScenarioNameSchema>;

/** One workspace entry a scenario declares as context: what the layout looks like at the verb. */
const exportLayoutEntry = z
  .strictObject({
    path: exportFilePath,
    type: z.enum(["file", "symlink", "hardlink", "special"]),
    link: linkTarget.optional(),
  })
  .refine(
    (entry) => (entry.type === "symlink") === (entry.link !== undefined),
    "Only symlink entries carry a link",
  );

function escapesExportDirectory(link: string): boolean {
  return link.startsWith("/") || link.split("/").some((part) => part === "..");
}

// Each scenario name pins the verb where §10.2 or §10.3 actually refuses it, and the condition.
const SCENARIO_CASES = {
  "undeclared-path": { verb: "export-read", condition: "undeclared-path" },
  "size-cap": { verb: "export-plan", condition: "over-cap" },
  "count-cap": { verb: "export-plan", condition: "over-cap" },
  hardlink: { verb: "export-plan", condition: "hardlink" },
  // §10.2 refuses a declared path that resolves through a symlink while planning, exactly as it
  // refuses a hard link, so symlink-escape shares the hardlink shape: a layout, no plan, no selection.
  "symlink-escape": { verb: "export-plan", condition: "symlink-escape" },
  "lease-expired": { verb: "export-plan", condition: "lease-expired" },
  "verb-not-granted": { verb: "export-plan", condition: "verb-not-granted" },
} as const satisfies Record<
  Exclude<ExportScenarioName, "digest-match">,
  { verb: ExportVerb; condition: ExportRefusalCondition }
>;

const scenarioBody = z.strictObject({
  name: ExportScenarioNameSchema,
  verb: ExportVerbSchema,
  refusal: ExportRefusalSchema.optional(),
  declaration: ExportOutputsSchema.optional(),
  plan: ExportPlanResponseSchema.optional(),
  selected: sortedExportPaths.optional(),
  layout: z.array(exportLayoutEntry).optional(),
  planned: ExportPlanFileSchema.optional(),
  read: ExportReadResponseSchema.optional(),
  // The class the node re-checks on the call; only verb-not-granted carries it.
  sandboxClass: SandboxClassSchema.optional(),
});

type Scenario = z.infer<typeof scenarioBody>;

// Each refusal scenario carries the inputs §10 needs to reach it, and the inputs alone decide
// which cap or rule fires, so size-cap and count-cap cannot collapse into one case.
function scenarioBodyMatches(value: Scenario): boolean {
  if (value.name === "digest-match") {
    return value.refusal === undefined && value.planned !== undefined && value.read !== undefined;
  }
  const expected = SCENARIO_CASES[value.name];
  if (value.verb !== expected.verb || value.refusal?.condition !== expected.condition) {
    return false;
  }
  const { declaration, plan, selected, layout } = value;
  if (declaration === undefined) return false;
  switch (value.name) {
    case "undeclared-path":
      return (
        selected !== undefined &&
        selected.some((path) => !declaration.paths.includes(path)) &&
        plan === undefined &&
        layout === undefined
      );
    case "size-cap":
      return (
        plan !== undefined &&
        plan.totalBytes > declaration.maxBytes &&
        plan.totalFiles <= declaration.maxFiles &&
        selected === undefined &&
        layout === undefined
      );
    case "count-cap":
      return (
        plan !== undefined &&
        plan.totalFiles > declaration.maxFiles &&
        plan.totalBytes <= declaration.maxBytes &&
        selected === undefined &&
        layout === undefined
      );
    case "hardlink":
      return (
        layout?.some((entry) => entry.type === "hardlink") === true &&
        plan === undefined &&
        selected === undefined
      );
    // Same shape as hardlink: §10.2 refuses the declared path at export-plan, before any selection.
    case "symlink-escape":
      return (
        layout?.some(
          (entry) => entry.type === "symlink" && escapesExportDirectory(entry.link ?? ""),
        ) === true &&
        plan === undefined &&
        selected === undefined
      );
    case "lease-expired":
      return plan === undefined && selected === undefined && layout === undefined;
    // An eligible kind whose class leaves export unset or false: the per-call grant re-check refuses.
    case "verb-not-granted":
      return (
        value.sandboxClass !== undefined &&
        hasKindExportEligibility(value.sandboxClass.kind) &&
        value.sandboxClass.export !== true &&
        plan === undefined &&
        selected === undefined &&
        layout === undefined
      );
    default:
      return false;
  }
}

export const ExportScenarioSchema = scenarioBody
  .refine(scenarioBodyMatches, "Scenario body does not match its §10.5 case")
  .refine(
    (value) => (value.name === "verb-not-granted") === (value.sandboxClass !== undefined),
    "Only verb-not-granted carries a class",
  );

export type ExportOutputs = z.infer<typeof ExportOutputsSchema>;
export type ExportPlanFile = z.infer<typeof ExportPlanFileSchema>;
export type ExportPlanRequest = z.infer<typeof ExportPlanRequestSchema>;
export type ExportPlanResponse = z.infer<typeof ExportPlanResponseSchema>;
export type ExportReadRequest = z.infer<typeof ExportReadRequestSchema>;
export type ExportReadResponse = z.infer<typeof ExportReadResponseSchema>;
export type ExportRefusal = z.infer<typeof ExportRefusalSchema>;
export type ExportScenario = z.infer<typeof ExportScenarioSchema>;
