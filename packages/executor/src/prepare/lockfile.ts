import { KeyedSet } from "@cell/contract/untrusted";

import type { WorkPacer } from "../workspace/work-pacer.js";

import { digestBytes } from "./cache-key.js";
import { hasCaseCollision, requireShort, spendEntry } from "./dependency-map.js";
import { JsonValueBudget, parseLockfileJson, parseManifestJson } from "./lockfile-json.js";
import {
  hasAllowedTupleMetadata,
  isExactSemVer,
  isPackageComponent,
  isPackageName,
  readCatalogs,
  readLockedOverrides,
  validateLockedWorkspace,
  validateManifestCatalogs,
  validateManifestOverrides,
  validateWorkspaceManifest,
} from "./lockfile-specs.js";
import { DEFAULT_PATTERN_COUNT, isDeclaredMember, parseMemberPatterns } from "./members.js";
import { isPatchMap, type PatchLimits, readPatchMap, validatePatches } from "./patches.js";
import {
  type DependencyInputs,
  isJsonObject,
  type JsonObject,
  objectEntries,
  PrepareInputError,
  type ValidatedInputs,
} from "./types.js";

export interface LockfileCandidates {
  readonly text?: Uint8Array;
  readonly binary?: Uint8Array;
}

export interface DependencyInputLimits extends PatchLimits {
  readonly lockfileBytes: number;
  readonly manifestBytes: number;
  readonly memberCount: number;
  /** Distinct patterns in the root manifest's workspaces declaration. */
  readonly patternCount: number;
  /** JSON values, primitives included, in the lockfile and all manifests together. */
  readonly valueCount: number;
}

export const DEFAULT_DEPENDENCY_INPUT_LIMITS: Readonly<DependencyInputLimits> = Object.freeze({
  lockfileBytes: 32 * 1024 * 1024,
  manifestBytes: 1024 * 1024,
  memberCount: 512,
  patternCount: DEFAULT_PATTERN_COUNT,
  // The largest patch map in 14 public bun.lock files has 26 entries.
  patchCount: 1024,
  patchFileBytes: 1024 * 1024,
  patchTotalBytes: 8 * 1024 * 1024,
  // The largest of those files (4.3 MB, 14,059 packages) holds 120,406 values. Bun writes 8 to 9
  // values for each package, so this is over four times that file: about 55,000 packages.
  valueCount: 500_000,
});

export async function selectLockfile(
  { text, binary }: LockfileCandidates,
  digest: string,
  pacer: WorkPacer,
  maxBytes = DEFAULT_DEPENDENCY_INPUT_LIMITS.lockfileBytes,
): Promise<ValidatedInputs["lockfile"]> {
  const bytes = text ?? binary;
  if (bytes === undefined) throw new PrepareInputError("Lockfile is missing");
  checkLockfileSize(bytes, maxBytes);
  if ((await digestBytes(bytes, pacer)).toString("hex") !== digest) {
    throw new PrepareInputError("Lockfile digest does not match");
  }
  if (text === undefined) throw new PrepareInputError("binary lockfile unsupported");
  return { name: "bun.lock", bytes: text };
}

interface BunLock {
  readonly lockfileVersion: 1 | 2;
  readonly configVersion: 0 | 1;
  readonly workspaces: JsonObject;
  readonly packages: JsonObject;
  /** All top-level fields, those above included. */
  readonly fields: JsonObject;
}

const allowedKeys = new Set([
  "lockfileVersion",
  "configVersion",
  "workspaces",
  "packages",
  "overrides",
  "catalog",
  "catalogs",
  "patchedDependencies",
  "trustedDependencies",
]);

/** Reports invalid JSON as an input error and passes on anything else, such as an ended lease. */
async function parseBytes<T>(message: string, parse: () => Promise<T>): Promise<T> {
  try {
    return await parse();
  } catch (error) {
    if (error instanceof SyntaxError) throw new PrepareInputError(message);
    throw error;
  }
}

function checkLockfileSize(bytes: Uint8Array, maxBytes: number): void {
  if (bytes.byteLength > maxBytes) throw new PrepareInputError("Lockfile exceeds size limit");
}

function validateLockfileKeys(lock: JsonObject): void {
  if (lock.has("resolutions")) throw new PrepareInputError("Disallowed dependency policy");
  for (const key of lock.keys()) {
    if (!allowedKeys.has(key)) throw new PrepareInputError("Unsupported Bun lockfile key");
  }
  if (!isPatchMap(lock.get("patchedDependencies")))
    throw new PrepareInputError("Invalid patched dependencies map");
}

export async function parseBunLock(
  bytes: Uint8Array,
  pacer: WorkPacer,
  maxBytes = DEFAULT_DEPENDENCY_INPUT_LIMITS.lockfileBytes,
  budget = new JsonValueBudget(DEFAULT_DEPENDENCY_INPUT_LIMITS.valueCount),
): Promise<BunLock> {
  checkLockfileSize(bytes, maxBytes);
  const {
    value: fields,
    versionToken,
    configToken,
  } = await parseBytes("Invalid Bun lockfile", () => parseLockfileJson(bytes, budget, pacer));
  if (!isJsonObject(fields)) throw new PrepareInputError("Invalid Bun lockfile");
  const lockfileVersion = fields.get("lockfileVersion");
  const configVersion = fields.has("configVersion") ? fields.get("configVersion") : 0;
  const workspaces = fields.get("workspaces");
  const packages = fields.get("packages");
  // Bun 1.4.3 writes v2 with the same workspace, package and config shapes checked here as v1.
  if (
    (lockfileVersion !== 1 && lockfileVersion !== 2) ||
    versionToken !== String(lockfileVersion)
  ) {
    throw new PrepareInputError("Unsupported Bun lockfile version");
  }
  if (
    (configVersion !== 0 && configVersion !== 1) ||
    (configToken !== undefined && configToken !== String(configVersion))
  ) {
    throw new PrepareInputError("Unsupported Bun config version");
  }
  validateLockfileKeys(fields);
  if (!isJsonObject(workspaces) || !isJsonObject(packages))
    throw new PrepareInputError("Invalid Bun lockfile");
  return { lockfileVersion, configVersion, workspaces, packages, fields };
}

// Use SHA-512 for ADR 0007's artifact verification because SHA-1 is not collision resistant.
const sha512 = /^sha512-[\dA-Za-z+/]{86}==$/u;

function isPackageKeyPrefix(prefix: string): boolean {
  let waitingForName = false;
  for (const segment of prefix.split("/")) {
    const scoped = segment.startsWith("@");
    if (scoped && waitingForName) return false;
    if (!isPackageComponent(scoped ? segment.slice(1) : segment)) return false;
    waitingForName = scoped;
  }
  return !waitingForName;
}

function matchesPackageKey(key: string, name: string): boolean {
  // npm: aliases are unsupported in sandbox v1, even when the tuple otherwise passes policy.
  if (key === name) return true;
  const suffix = `/${name}`;
  return key.endsWith(suffix) && isPackageKeyPrefix(key.slice(0, -suffix.length));
}

function isAllowedRegistry(
  value: unknown,
  name: string,
  version: string,
  origins: ReadonlySet<string>,
): boolean {
  if (typeof value !== "string") return false;
  if (value === "") return true;
  const unscopedName = name.slice(name.lastIndexOf("/") + 1);
  const path = `/${name}/-/${unscopedName}-${version}.tgz`;
  if (!value.endsWith(path)) return false;
  // Only a configured origin is parsed, so no URL of the lockfile's own length is.
  const origin = value.slice(0, -path.length);
  if (!origins.has(origin)) return false;
  const url = URL.parse(value);
  return (
    url !== null && (url.protocol === "http:" || url.protocol === "https:") && url.origin === origin
  );
}

async function isRegistryTuple(
  tuple: readonly unknown[],
  name: string,
  version: string,
  origins: ReadonlySet<string>,
  pacer: WorkPacer,
): Promise<boolean> {
  const [, registry, metadata, integrity] = tuple;
  return (
    tuple.length === 4 &&
    isExactSemVer(version) &&
    isAllowedRegistry(registry, name, version, origins) &&
    isJsonObject(metadata) &&
    (await hasAllowedTupleMetadata(metadata, pacer)) &&
    typeof integrity === "string" &&
    sha512.test(integrity)
  );
}

function isWorkspaceTuple(
  tuple: readonly unknown[],
  path: string,
  name: string,
  workspaces: BunLock["workspaces"],
): boolean {
  const workspace = workspaces.get(path);
  return (
    tuple.length === 1 && path !== "" && isJsonObject(workspace) && workspace.get("name") === name
  );
}

async function readPackageTuple(
  key: string,
  value: unknown,
  workspaces: BunLock["workspaces"],
  origins: ReadonlySet<string>,
  pacer: WorkPacer,
): Promise<{ name: string; registryKey?: string } | undefined> {
  if (!Array.isArray(value)) return undefined;
  const tuple: readonly unknown[] = value;
  const [resolution] = tuple;
  if (typeof resolution !== "string") return undefined;
  requireShort(resolution);
  await spendEntry(pacer, key.length + resolution.length);
  const separator = resolution.indexOf("@", 1);
  if (separator === -1) return undefined;
  const name = resolution.slice(0, separator);
  if (!isPackageName(name) || !matchesPackageKey(key, name)) return undefined;
  const version = resolution.slice(separator + 1);
  if (version.startsWith("workspace:")) {
    return isWorkspaceTuple(tuple, version.slice("workspace:".length), name, workspaces)
      ? { name }
      : undefined;
  }
  return (await isRegistryTuple(tuple, name, version, origins, pacer))
    ? { name, registryKey: resolution }
    : undefined;
}

export async function validateLockfilePolicy(
  lock: BunLock,
  members: readonly string[],
  registryOrigins: readonly string[],
  pacer: WorkPacer,
): Promise<void> {
  await validateLockedWorkspaces(lock, members, pacer);
  await validateLockedPackages(
    lock,
    registryOrigins,
    DEFAULT_DEPENDENCY_INPUT_LIMITS.patchCount,
    pacer,
  );
}

async function validateLockedWorkspaces(
  lock: BunLock,
  members: readonly string[],
  pacer: WorkPacer,
): Promise<void> {
  const memberSet = new KeyedSet(members);
  const mismatch = "Lockfile workspace members do not match";
  if (lock.workspaces.size - (lock.workspaces.has("") ? 1 : 0) !== memberSet.size)
    throw new PrepareInputError(mismatch);
  for (const path of lock.workspaces.keys()) {
    if (path !== "" && !memberSet.has(path)) throw new PrepareInputError(mismatch);
  }
  for (const [, fields] of objectEntries(lock.workspaces))
    await validateLockedWorkspace(fields, pacer);
}

async function validateLockedPackages(
  lock: BunLock,
  registryOrigins: readonly string[],
  maxPatches: number,
  pacer: WorkPacer,
): Promise<{
  catalogs: Awaited<ReturnType<typeof readCatalogs>>;
  overrides: Awaited<ReturnType<typeof readLockedOverrides>>;
  registryKeys: ReadonlySet<string>;
  patches: ReadonlyMap<string, string>;
}> {
  if (await hasCaseCollision(lock.packages, pacer)) {
    throw new PrepareInputError("Disallowed lockfile package");
  }
  const origins = new Set(registryOrigins);
  const packageNames = new KeyedSet<string>();
  const registryKeys = new KeyedSet<string>();
  for (const [key, value] of lock.packages) {
    const pkg = await readPackageTuple(key, value, lock.workspaces, origins, pacer);
    if (pkg === undefined) throw new PrepareInputError("Disallowed lockfile package");
    packageNames.add(pkg.name);
    if (pkg.registryKey !== undefined) registryKeys.add(pkg.registryKey);
  }
  return {
    catalogs: await readCatalogs(lock.fields, pacer),
    overrides: await readLockedOverrides(lock.fields, packageNames, pacer),
    registryKeys,
    patches: await readPatchMap(
      lock.fields.get("patchedDependencies"),
      registryKeys,
      maxPatches,
      pacer,
    ),
  };
}

function checkManifestSize(bytes: Uint8Array, maxBytes: number): void {
  if (bytes.byteLength > maxBytes) throw new PrepareInputError("Manifest exceeds size limit");
}

async function parseManifest(
  bytes: Uint8Array,
  budget: JsonValueBudget,
  pacer: WorkPacer,
): Promise<JsonObject> {
  const value = await parseBytes("Invalid package.json", () =>
    parseManifestJson(bytes, budget, pacer),
  );
  if (!isJsonObject(value)) throw new PrepareInputError("Invalid package.json");
  return value;
}

async function validateMembers(
  members: DependencyInputs["members"],
  patterns: readonly string[],
  limits: DependencyInputLimits,
  pacer: WorkPacer,
): Promise<DependencyInputs["members"]> {
  if (members.length > limits.memberCount)
    throw new PrepareInputError("Too many workspace members");
  const declared = new KeyedSet(patterns);
  const seen = new KeyedSet<string>();
  for (const { path, manifest } of members) {
    if (!isDeclaredMember(path, declared))
      throw new PrepareInputError("Undeclared workspace member");
    if (seen.has(path)) throw new PrepareInputError("Duplicate workspace member");
    seen.add(path);
    checkManifestSize(manifest, limits.manifestBytes);
    await spendEntry(pacer, path.length);
  }
  return members.toSorted((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

function candidates(selected: DependencyInputs["lockfile"]): LockfileCandidates {
  if (selected === null) return {};
  return selected.name === "bun.lock" ? { text: selected.bytes } : { binary: selected.bytes };
}

/**
 * Checks all inputs and yields the event loop between bounded steps, so that other requests go on
 * however large the inputs are. What `pacer` throws after a yield ends the work and is passed on.
 * The caller must not change the bytes before the work has settled.
 */
export async function validateDependencyInputs(
  inputs: DependencyInputs,
  digest: string,
  origins: readonly string[],
  pacer: WorkPacer,
  overrides?: Partial<DependencyInputLimits>,
): Promise<ValidatedInputs> {
  const limits = { ...DEFAULT_DEPENDENCY_INPUT_LIMITS, ...overrides };
  const lockfile = await selectLockfile(
    candidates(inputs.lockfile),
    digest,
    pacer,
    limits.lockfileBytes,
  );
  const { rootManifest } = inputs;
  if (rootManifest === null) throw new PrepareInputError("Root package.json is missing");
  checkManifestSize(rootManifest, limits.manifestBytes);
  const budget = new JsonValueBudget(limits.valueCount);
  const root = await parseManifest(rootManifest, budget, pacer);
  const patterns = parseMemberPatterns(root.get("workspaces"), limits.patternCount);
  const members = await validateMembers(inputs.members, patterns, limits, pacer);
  const lock = await parseBunLock(lockfile.bytes, pacer, limits.lockfileBytes, budget);
  await validateLockedWorkspaces(
    lock,
    members.map(({ path }) => path),
    pacer,
  );
  await validateWorkspaceManifest(root, lock.workspaces.get(""), pacer);
  for (const { path, manifest } of members) {
    const fields = await parseManifest(manifest, budget, pacer);
    if (fields.has("patchedDependencies"))
      throw new PrepareInputError("Workspace members cannot declare patched dependencies");
    await validateWorkspaceManifest(fields, lock.workspaces.get(path), pacer);
  }
  const policy = await validateLockedPackages(lock, origins, limits.patchCount, pacer);
  await validateManifestCatalogs(root, policy.catalogs, pacer);
  await validateManifestOverrides(root, policy.overrides, pacer);
  const rootPatches = await readPatchMap(
    root.get("patchedDependencies"),
    policy.registryKeys,
    limits.patchCount,
    pacer,
  );
  // The typed API requires patches, but older in-process providers omit it.
  const candidate: unknown = inputs.patches;
  const supplied = candidate === undefined ? [] : candidate;
  if (!Array.isArray(supplied)) throw new PrepareInputError("Invalid patch files");
  const patches = await validatePatches(rootPatches, policy.patches, supplied, limits, pacer);
  return { lockfile, rootManifest, members, patches };
}
