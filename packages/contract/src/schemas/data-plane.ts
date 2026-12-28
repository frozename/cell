import { z } from "zod";

import { JsonEntries, KeyedMap } from "../untrusted/index.js";
import { boundedArray, boundedTuple, elementSteps, textCost } from "./bounded-elements.js";
import { ExecTokenSchema, maxExecTokenLength } from "./claims.js";
import { hasNoCredentialContent, isDeniedFileBasename } from "./credential-policy.js";
import {
  BunVersion,
  FlavourSchema,
  NonnegativeInt,
  PositiveInt,
  ToolchainsSchema,
  unique,
} from "./kinds-and-classes.js";
import { confinedLink, confinedLinkSteps } from "./link-resolution.js";
import {
  globPattern,
  isSourceComponent,
  linkTarget,
  observedPath,
  sandboxRoot,
  unmanagedSourcePath,
  workspacePath,
} from "./path-text.js";
import { runSteps, runStepsPaced, type Spent, type Steps } from "./steps.js";
import { boundedText, Identifier, lineText, OpaqueCursor } from "./text.js";
import { type DataPlaneVerb, DataPlaneVerbSchema } from "./verbs.js";

export const RequestHeaderSchema = z.strictObject({
  verb: DataPlaneVerbSchema,
  execToken: boundedText(maxExecTokenLength),
  args: z.unknown().refine((value) => value !== undefined, "Missing arguments"),
});

function request<V extends z.ZodLiteral<DataPlaneVerb>, A extends z.ZodType>(
  verb: V,
  args: A,
): z.ZodObject<{ verb: V; execToken: typeof ExecTokenSchema; args: A }> {
  return z.strictObject({ verb, execToken: ExecTokenSchema, args });
}

export type Request<V extends DataPlaneVerb, Args = Record<string, never>> = z.infer<
  ReturnType<typeof request<z.ZodLiteral<V>, z.ZodType<Args>>>
>;

const empty = z.strictObject({});
const sha256 = z.string().regex(/^[0-9a-f]{64}$/);
export const CacheKeySchema = sha256;
export type CacheKey = z.infer<typeof CacheKeySchema>;
const permissionMask = NonnegativeInt.max(0o777);
const transferBytes = NonnegativeInt.max(536870912);
const maxInlineBytes = 1048576;
/** Entries one `sync-plan` manifest may hold; a sync archive carries no more. */
export const MAX_MANIFEST_ENTRIES = 100_000;
/** Arguments and environment entries one command may hold, each counted separately. */
export const MAX_ARGV_ENTRIES = 65_536;
export const MAX_ENV_ENTRIES = 65_536;
const nonnegative = z.number().nonnegative();

const directoryBase = z.union([z.literal("."), workspacePath]);

function compareBytes(left: Uint8Array, right: Uint8Array): number {
  const shared = Math.min(left.length, right.length);
  for (let index = 0; index < shared; index++) {
    const difference = (left[index] ?? 0) - (right[index] ?? 0);
    if (difference !== 0) return difference;
  }
  return left.length - right.length;
}

/** Whether each path comes after the one before it, by its UTF-8 bytes. */
function ascending(): (path: string) => boolean {
  const encoder = new TextEncoder();
  let previous: Uint8Array | undefined;
  return (path) => {
    const current = encoder.encode(path);
    const ordered = previous === undefined || compareBytes(previous, current) < 0;
    previous = current;
    return ordered;
  };
}

export function sortedPaths(paths: readonly string[]): boolean {
  return paths.every(ascending());
}

const inlineBase64 = boundedText(Math.ceil(maxInlineBytes / 3) * 4)
  .pipe(z.base64())
  .pipe(
    z.string().refine((value) => {
      const bytes = atob(value);
      return (
        bytes.length <= maxInlineBytes && btoa(bytes) === value && hasNoCredentialContent(bytes)
      );
    }, "Expected canonical base64 within the inline limit and content policy"),
  );

/** The data-plane protocol number a `hello` reply carries. */
export const DATA_PLANE_PROTOCOL = 3;

export const HelloRequestSchema = request(z.literal(["hello", "version"]), empty);
export const HelloResponseSchema = z.strictObject({
  protocol: z.literal(DATA_PLANE_PROTOCOL),
  contract: z.literal("v1"),
  flavour: FlavourSchema,
  toolchains: ToolchainsSchema,
  root: sandboxRoot,
  verbs: z
    .array(DataPlaneVerbSchema)
    .refine(unique, "Duplicate advertised verb")
    .refine((verbs) => {
      const names = new Set(verbs);
      return names.has("hello") === names.has("version") && names.has("exec") === names.has("run");
    }, "Advertise both names of an aliased verb"),
});

export const ProbeRequestSchema = request(
  z.literal("probe"),
  z.strictObject({ bun: BunVersion.optional() }),
);
export const ProbeResponseSchema = z.strictObject({
  flavour: FlavourSchema,
  toolchains: ToolchainsSchema,
});

export const EntryMetadataSchema = z.strictObject({
  path: workspacePath,
  size: NonnegativeInt,
  mtime: NonnegativeInt,
  mode: permissionMask,
});

export const regularFilePath = workspacePath.refine(
  (path) => !isDeniedFileBasename(path),
  "Denied regular filename",
);
const observedFile = EntryMetadataSchema.extend({ type: z.literal("file"), sha256 });
const directoryEntry = EntryMetadataSchema.extend({
  type: z.literal("directory"),
  size: z.literal(0),
});
const symlinkEntry = EntryMetadataSchema.extend({
  type: z.literal("symlink"),
  size: z.literal(0),
  link: linkTarget,
});
const manifestEntry = z.discriminatedUnion("type", [
  observedFile.extend({ path: regularFilePath }),
  directoryEntry,
  symlinkEntry,
]);

export const ManifestEntrySchema = manifestEntry.refine(
  (entry) => entry.type !== "symlink" || confinedLink(entry.path, entry.link),
  "Unsafe symlink target",
);

type TreeEntry = z.infer<typeof manifestEntry>;
const treeEntryCost = 256;
const listedEntryCost = 128;

/** Unique source paths, each below a directory entry. */
function* treeShapeSteps(entries: readonly TreeEntry[]): Steps<boolean> {
  const types = new KeyedMap<string, TreeEntry["type"]>();
  for (const { path, type } of entries) {
    types.set(path, type);
    yield treeEntryCost + path.length;
  }
  if (types.size !== entries.length) return false;
  for (const { path } of entries) {
    // The other components belong to the parents, which are entries themselves.
    const slash = path.lastIndexOf("/");
    if (
      !isSourceComponent(path.slice(slash + 1)) ||
      (slash !== -1 && types.get(path.slice(0, slash)) !== "directory")
    )
      return false;
    yield treeEntryCost + path.length;
  }
  return true;
}

function* treeLinkSteps(entries: readonly TreeEntry[]): Steps<boolean> {
  const links = new KeyedMap<string, string>();
  for (const entry of entries) {
    if (entry.type === "symlink") links.set(entry.path, entry.link);
    yield listedEntryCost;
  }
  return yield* confinedLinkSteps(links);
}

// Links are resolved only in a tree whose every path has its parents.
const treeShape = {
  error: "Expected unique source paths with directory parents",
  abort: true,
};
const inspectedEntry = z.discriminatedUnion("type", [observedFile, directoryEntry, symlinkEntry]);

function* entrySteps(
  value: unknown,
  max: number,
  element: z.ZodType<ManifestEntry>,
): Steps<ManifestEntry[] | undefined> {
  const taken = yield* elementSteps(
    value,
    max,
    () => element,
    (entry) => entry.path.length + (entry.type === "symlink" ? entry.link.length : 0),
  );
  if (!taken.ok) return undefined;
  const { items } = taken;
  return (yield* treeShapeSteps(items)) && (yield* treeLinkSteps(items)) ? items : undefined;
}

/**
 * The `manifest` of a `SyncPlanRequestSchema` request, validated in bounded steps so that a host
 * can let other work run. `spent` receives the cost of each step. The caller must not change the
 * value before the promise settles.
 */
export async function parseManifestPaced(
  value: unknown,
  spent: Spent,
): Promise<ManifestEntry[] | undefined> {
  return await runStepsPaced(entrySteps(value, MAX_MANIFEST_ENTRIES, manifestEntry), spent);
}

/**
 * Validates an inspection in the same steps. It may include stale denied regular files, so that
 * planning can remove them.
 */
export async function parseWorkspaceInspectionPaced(
  value: unknown,
  spent: Spent,
): Promise<ManifestEntry[] | undefined> {
  return await runStepsPaced(entrySteps(value, Infinity, inspectedEntry), spent);
}

/** Whether entries that are each valid also form a workspace tree, checked in the same steps. */
export async function isWorkspaceTreePaced(
  entries: readonly ManifestEntry[],
  spent: Spent,
): Promise<boolean> {
  function* steps(): Steps<boolean> {
    return (yield* treeShapeSteps(entries)) && (yield* treeLinkSteps(entries));
  }
  return await runStepsPaced(steps(), spent);
}

export const SyncPlanRequestSchema = request(
  z.literal("sync-plan"),
  z.strictObject({
    manifest: boundedArray(MAX_MANIFEST_ENTRIES, manifestEntry)
      .refine((entries) => runSteps(treeShapeSteps(entries)), treeShape)
      // The full manifest validates every regular entry, including the final file reached by a link.
      .refine((entries) => runSteps(treeLinkSteps(entries)), "Unsafe symlink target"),
  }),
);
const syncPlanWireArgs = z.strictObject({
  manifest: z.custom<unknown[]>(
    (value) => Array.isArray(value) && value.length <= MAX_MANIFEST_ENTRIES,
  ),
});
export function parseSyncPlanWireArgs(
  value: unknown,
): z.infer<typeof syncPlanWireArgs> | undefined {
  return syncPlanWireArgs.safeParse(value).data;
}
const sourcePath = workspacePath.refine(unmanagedSourcePath, "Managed path");
const observedSourcePath = observedPath.refine(unmanagedSourcePath, "Managed path");
const sourcePaths = (path: typeof workspacePath): z.ZodArray<typeof workspacePath> =>
  z.array(path).refine(sortedPaths, "Expected UTF-8 byte order");
export const SyncPlanResponseSchema = z.strictObject({
  planId: Identifier,
  need: sourcePaths(sourcePath),
  // Names retained entries, which a process in the workspace can nest past the path limit.
  remove: sourcePaths(observedSourcePath),
});

const pathList = z.custom<unknown[]>((value) => Array.isArray(value));
const syncPlanWireResponse = SyncPlanResponseSchema.extend({ need: pathList, remove: pathList });

function* pathSteps(paths: unknown[], path: typeof workspacePath): Steps<string[] | undefined> {
  const taken = yield* elementSteps(
    paths,
    Infinity,
    () => path,
    ({ length }) => length,
  );
  if (!taken.ok) return undefined;
  const inOrder = ascending();
  for (const item of taken.items) {
    if (!inOrder(item)) return undefined;
    yield textCost(item.length);
  }
  return taken.items;
}

/** A `SyncPlanResponseSchema` value, validated in the same steps as `parseManifestPaced`. */
export async function parseSyncPlanResponsePaced(
  value: unknown,
  spent: Spent,
): Promise<SyncPlanResponse | undefined> {
  const response = syncPlanWireResponse.safeParse(value).data;
  if (response === undefined) return undefined;
  const need = await runStepsPaced(pathSteps(response.need, sourcePath), spent);
  if (need === undefined) return undefined;
  const remove = await runStepsPaced(pathSteps(response.remove, observedSourcePath), spent);
  return remove === undefined ? undefined : { planId: response.planId, need, remove };
}
const syncApplyWireArgs = z.strictObject({
  planId: Identifier,
  bytes: NonnegativeInt,
});
export function parseSyncApplyWireArgs(
  value: unknown,
): z.infer<typeof syncApplyWireArgs> | undefined {
  return syncApplyWireArgs.safeParse(value).data;
}
export const SyncApplyRequestSchema = request(
  z.literal("sync-apply"),
  syncApplyWireArgs.extend({ bytes: transferBytes }),
);
export const SyncApplyResponseSchema = z.strictObject({
  applied: NonnegativeInt,
  bytes: transferBytes,
});

export const GitOidSchema = z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/);
export const PrepareRequestSchema = request(
  z.literal("prepare"),
  z.strictObject({
    lockfileDigest: sha256,
    bun: BunVersion,
    gitContext: z.strictObject({ head: GitOidSchema, dirty: z.boolean() }).nullable(),
  }),
);
export const PrepareResponseSchema = z.strictObject({
  cacheKey: CacheKeySchema,
  hit: z.boolean(),
  secs: nonnegative,
});

const childText = lineText
  .refine((value) => !value.includes("\0"), "Unexpected NUL in command data")
  .refine(hasNoCredentialContent, "Credential content in command data");
const envName = /^[A-Za-z_][A-Za-z0-9_]*$/;
const wireArg = lineText.refine((value) => !value.includes("\0"), "Unexpected NUL in argv");
const envSize = `Expected an environment map of at most ${String(MAX_ENV_ENTRIES)} entries`;
const boundedEnv = z.custom<object>(
  (value) =>
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    Object.keys(value).length <= MAX_ENV_ENTRIES,
  envSize,
);
// The names stay data until policy has seen every one of them, so none becomes a property here.
const wireEnv = z
  .custom<JsonEntries>(
    (value) => value instanceof JsonEntries && value.size <= MAX_ENV_ENTRIES,
    envSize,
  )
  .transform((entries, ctx) => {
    const pairs: [name: string, value: string][] = [];
    for (const [name, value] of entries) {
      if (!envName.test(name) || typeof value !== "string") {
        ctx.addIssue("Expected environment names with text values");
        return z.NEVER;
      }
      pairs.push([name, value]);
    }
    return pairs;
  });
const execWireArgs = z.strictObject({
  execId: OpaqueCursor,
  argv: boundedTuple(MAX_ARGV_ENTRIES, wireArg.min(1), wireArg),
  cwd: directoryBase,
  env: wireEnv,
  timeoutS: PositiveInt,
  outputMaxBytes: PositiveInt,
  stdin: lineText.nullable(),
});
/**
 * The arguments of an `exec` or `run` header before policy. `env` must come from a `JsonReader`
 * that gives it as `JsonEntries`, and is returned as a list of names and values.
 */
export function parseExecWireArgs(value: unknown): z.infer<typeof execWireArgs> | undefined {
  return execWireArgs.safeParse(value).data;
}
export const ExecArgsSchema = execWireArgs.omit({ stdin: true }).extend({
  argv: boundedTuple(MAX_ARGV_ENTRIES, childText.min(1), childText),
  cwd: directoryBase.refine(hasNoCredentialContent, "Credential content in cwd"),
  env: boundedEnv.pipe(z.record(lineText.regex(envName), childText)),
});

export const ExecRequestSchema = request(
  z.literal(["exec", "run"]),
  ExecArgsSchema.extend({
    stdin: inlineBase64.nullable(),
  }),
);
export const AttachRequestSchema = request(
  z.literal("attach"),
  ExecArgsSchema.extend({
    io: z.discriminatedUnion("mode", [
      z.strictObject({ mode: z.literal("stdio") }),
      z.strictObject({ mode: z.literal("pty"), cols: PositiveInt, rows: PositiveInt }),
    ]),
  }),
);
export const StreamResultSchema = z
  .strictObject({
    rc: NonnegativeInt.max(255),
    secs: nonnegative,
    cpuS: nonnegative,
    peakRssKiB: NonnegativeInt,
    timedOut: z.boolean(),
  })
  .refine(({ rc, timedOut }) => !timedOut || rc === 124, "A node timeout must exit 124");

export const SignalRequestSchema = request(
  z.literal("signal"),
  z.strictObject({
    execId: OpaqueCursor,
    sig: z.enum(["SIGINT", "SIGTERM", "SIGKILL"]),
  }),
);
export const SignalResponseSchema = z.strictObject({ signalled: z.boolean() });

export const GitInRequestSchema = request(
  z.literal("git-in"),
  z.strictObject({
    head: GitOidSchema,
    bytes: transferBytes,
  }),
);
export const GitInResponseSchema = z.strictObject({ head: GitOidSchema });
export const SyncOutRequestSchema = request(
  z.literal("sync-out"),
  z.strictObject({ since: GitOidSchema }),
);
export const WriteBackRefusalSchema = z.strictObject({
  path: observedPath.optional(),
  reason: z.enum(["denied-path", "unsafe-entry", "secret-content"]),
});
const base = GitOidSchema;
export const SyncOutResponseSchema = z.discriminatedUnion("format", [
  z.strictObject({
    format: z.literal("git-bundle"),
    base,
    head: GitOidSchema,
    bytes: transferBytes,
  }),
  z.strictObject({ format: z.literal("git-patch"), base, bytes: transferBytes }),
  z.strictObject({ format: z.literal("none"), base, bytes: z.literal(0) }),
  z.strictObject({
    format: z.literal("refused"),
    base,
    bytes: z.literal(0),
    refused: z.tuple([WriteBackRefusalSchema], WriteBackRefusalSchema),
  }),
]);

export const FsRequestSchema = request(
  z.literal("fs"),
  z.discriminatedUnion("op", [
    z.strictObject({ op: z.literal("read"), path: regularFilePath }),
    z.strictObject({ op: z.literal("stat"), path: workspacePath }),
    z.strictObject({ op: z.literal("list"), path: directoryBase }),
    z.strictObject({
      op: z.literal("write"),
      path: regularFilePath.refine(unmanagedSourcePath, "Managed path"),
      data: inlineBase64,
      mode: permissionMask.optional(),
    }),
    z.strictObject({ op: z.literal("glob"), path: directoryBase, pattern: globPattern }),
  ]),
);
export const FsResponseSchema = z.discriminatedUnion("op", [
  z.strictObject({ op: z.literal("read"), data: inlineBase64 }),
  z.strictObject({ op: z.literal("write"), bytes: NonnegativeInt.max(maxInlineBytes) }),
  z.strictObject({
    op: z.literal("stat"),
    entry: ManifestEntrySchema,
  }),
  z.strictObject({
    op: z.literal(["list", "glob"]),
    paths: z.array(observedPath).refine(sortedPaths, "Expected UTF-8 byte order"),
  }),
]);

export const GcRequestSchema = request(z.literal("gc"), empty);
export const GcResponseSchema = z.strictObject({
  removed: NonnegativeInt,
  bytes: NonnegativeInt,
  inodes: NonnegativeInt,
});

export const DataPlaneRequestSchema = z.discriminatedUnion("verb", [
  HelloRequestSchema,
  ProbeRequestSchema,
  SyncPlanRequestSchema,
  SyncApplyRequestSchema,
  PrepareRequestSchema,
  ExecRequestSchema,
  AttachRequestSchema,
  SignalRequestSchema,
  GitInRequestSchema,
  SyncOutRequestSchema,
  FsRequestSchema,
  GcRequestSchema,
]);

export type RequestHeader = z.infer<typeof RequestHeaderSchema>;
export type HelloRequest = z.infer<typeof HelloRequestSchema>;
export type HelloResponse = z.infer<typeof HelloResponseSchema>;
export type ProbeRequest = z.infer<typeof ProbeRequestSchema>;
export type ProbeResponse = z.infer<typeof ProbeResponseSchema>;
export type EntryMetadata = z.infer<typeof EntryMetadataSchema>;
export type ManifestEntry = z.infer<typeof ManifestEntrySchema>;
export type SyncPlanRequest = z.infer<typeof SyncPlanRequestSchema>;
export type SyncPlanResponse = z.infer<typeof SyncPlanResponseSchema>;
export type SyncApplyRequest = z.infer<typeof SyncApplyRequestSchema>;
export type SyncApplyResponse = z.infer<typeof SyncApplyResponseSchema>;
export type GitOid = z.infer<typeof GitOidSchema>;
export type PrepareRequest = z.infer<typeof PrepareRequestSchema>;
export type PrepareResponse = z.infer<typeof PrepareResponseSchema>;
export type ExecArgs = z.infer<typeof ExecArgsSchema>;
export type ExecRequest = z.infer<typeof ExecRequestSchema>;
export type AttachRequest = z.infer<typeof AttachRequestSchema>;
export type StreamResult = z.infer<typeof StreamResultSchema>;
export type SignalRequest = z.infer<typeof SignalRequestSchema>;
export type SignalResponse = z.infer<typeof SignalResponseSchema>;
export type GitInRequest = z.infer<typeof GitInRequestSchema>;
export type GitInResponse = z.infer<typeof GitInResponseSchema>;
export type SyncOutRequest = z.infer<typeof SyncOutRequestSchema>;
export type WriteBackRefusal = z.infer<typeof WriteBackRefusalSchema>;
export type SyncOutResponse = z.infer<typeof SyncOutResponseSchema>;
export type FsRequest = z.infer<typeof FsRequestSchema>;
export type FsResponse = z.infer<typeof FsResponseSchema>;
export type GcRequest = z.infer<typeof GcRequestSchema>;
export type GcResponse = z.infer<typeof GcResponseSchema>;
export type DataPlaneRequest = z.infer<typeof DataPlaneRequestSchema>;
