import { z } from "zod";

import { sortedPaths, workspacePath } from "./data-plane.js";
import { type DataPlaneErrorCode, DataPlaneErrorCodeSchema } from "./errors.js";
import { NonnegativeInt, PositiveInt, unique } from "./kinds-and-classes.js";

// Sandbox contract v1 §10 (draft, not in force). The verbs live in their own closed enum because
// DataPlaneVerbSchema is closed at v1: no signed exec claim can carry a draft verb until #168 and
// the section 2 amendment land, so no kind or class can grant them today.
export const ExportVerbSchema = z.enum(["export-plan", "export-read"]);
export type ExportVerb = z.infer<typeof ExportVerbSchema>;

// §10.1 defaults: maxBytes is the existing 512 MiB transfer cap and maxFiles is 1024.
// A declaration may lower either bound but never raise it above these.
export const EXPORT_MAX_BYTES = 536870912;
export const EXPORT_MAX_FILES = 1024;

const sha256Digest = z.string().regex(/^[0-9a-f]{64}$/);
const empty = z.strictObject({});

// The draft envelope mirrors the data-plane request shape. It validates the token as an
// unpadded string, like RequestHeaderSchema, because a v1 exec token cannot carry the verbs yet.
function draftRequest<V extends z.ZodLiteral<ExportVerb>, A extends z.ZodType>(
  verb: V,
  args: A,
): z.ZodObject<{ verb: V; execToken: z.ZodString; args: A }> {
  return z.strictObject({ verb, execToken: z.string().min(1), args });
}

export type ExportRequest<V extends ExportVerb, Args = Record<string, never>> = z.infer<
  ReturnType<typeof draftRequest<z.ZodLiteral<V>, z.ZodType<Args>>>
>;

export const ExportOutputsSchema = z.strictObject({
  paths: z
    .array(workspacePath)
    .refine(unique, "Duplicate export path")
    .refine(sortedPaths, "Expected UTF-8 byte order"),
  maxBytes: PositiveInt.max(EXPORT_MAX_BYTES),
  maxFiles: PositiveInt.max(EXPORT_MAX_FILES),
});

export const ExportPlanFileSchema = z.strictObject({
  path: workspacePath,
  sha256: sha256Digest,
  size: NonnegativeInt,
});

// Ascending order implies uniqueness, so one check covers both.
const sortedPlanFiles = z
  .array(ExportPlanFileSchema)
  .refine((files) => sortedPaths(files.map(({ path }) => path)), "Expected UTF-8 byte order");

export const ExportPlanRequestSchema = draftRequest(z.literal("export-plan"), empty);
export const ExportPlanResponseSchema = z
  .strictObject({
    files: sortedPlanFiles,
    totalBytes: NonnegativeInt,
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
    paths: z
      .array(workspacePath)
      .min(1, "Expected a non-empty selection")
      .refine(sortedPaths, "Expected UTF-8 byte order"),
  }),
);
export const ExportReadResponseSchema = z.strictObject({
  bytes: NonnegativeInt.max(EXPORT_MAX_BYTES),
  sha256: sha256Digest,
});

/** §10.4 refusal conditions. The plan's `ExportTooLarge` is not a wire code; it is `over-cap`. */
export const ExportRefusalConditionSchema = z.enum([
  "over-cap",
  "undeclared-path",
  "symlink-escape",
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
  "symlink-escape",
  "digest-match",
  "lease-expired",
]);
export type ExportScenarioName = z.infer<typeof ExportScenarioNameSchema>;

const SCENARIO_CONDITIONS = {
  "undeclared-path": "undeclared-path",
  "size-cap": "over-cap",
  "count-cap": "over-cap",
  "symlink-escape": "symlink-escape",
  "lease-expired": "lease-expired",
} as const satisfies Record<Exclude<ExportScenarioName, "digest-match">, ExportRefusalCondition>;

export const ExportScenarioSchema = z
  .strictObject({
    name: ExportScenarioNameSchema,
    verb: ExportVerbSchema,
    refusal: ExportRefusalSchema.optional(),
    planned: ExportPlanFileSchema.optional(),
    read: ExportReadResponseSchema.optional(),
  })
  .refine((value) => {
    if (value.name === "digest-match") {
      return value.refusal === undefined && value.planned !== undefined && value.read !== undefined;
    }
    return (
      value.planned === undefined &&
      value.read === undefined &&
      SCENARIO_CONDITIONS[value.name] === value.refusal?.condition
    );
  }, "Scenario body does not match its §10.5 case");

export type ExportOutputs = z.infer<typeof ExportOutputsSchema>;
export type ExportPlanFile = z.infer<typeof ExportPlanFileSchema>;
export type ExportPlanRequest = z.infer<typeof ExportPlanRequestSchema>;
export type ExportPlanResponse = z.infer<typeof ExportPlanResponseSchema>;
export type ExportReadRequest = z.infer<typeof ExportReadRequestSchema>;
export type ExportReadResponse = z.infer<typeof ExportReadResponseSchema>;
export type ExportRefusal = z.infer<typeof ExportRefusalSchema>;
export type ExportScenario = z.infer<typeof ExportScenarioSchema>;
