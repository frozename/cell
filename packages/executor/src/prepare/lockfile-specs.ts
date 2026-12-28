import { KeyedMap, KeyedSet } from "@cell/contract/untrusted";

import type { WorkPacer } from "../workspace/work-pacer.js";

import {
  equalEntries,
  isSpecMap,
  requireShort,
  type SpecMap,
  spendEntry,
} from "./dependency-map.js";
import { isJsonObject, type JsonObject, PrepareInputError } from "./types.js";

const dependencyMaps = [
  "dependencies",
  "devDependencies",
  "optionalDependencies",
  "peerDependencies",
];
const lockedWorkspaceKeys = new Set([
  "name",
  "version",
  "bin",
  "binDir",
  "optionalPeers",
  ...dependencyMaps,
]);
const packageComponent = /^[\w.~-]+$/u;
const versionNumber = /^(?:0|[1-9]\d*)$/u;
const versionIdentifier = /^[\dA-Za-z-]+$/u;
const leadingZero = /^0\d+$/u;
const wildcard = new Set(["x", "X", "*"]);
const workspaceSelector = new Set(["*", "^", "~"]);
const comparator = /^(?:[<>]=?|[=~^])/u;
const catalogSelector = /^[\w.-]*$/u;

export function isPackageComponent(part: string): boolean {
  return (
    !part.startsWith(".") && part.toLowerCase() !== "node_modules" && packageComponent.test(part)
  );
}

export function isPackageName(name: string): boolean {
  if (!name.startsWith("@")) return isPackageComponent(name);
  const parts = name.slice(1).split("/");
  return parts.length === 2 && parts.every(isPackageComponent);
}

function isPrereleaseIdentifier(part: string): boolean {
  return versionIdentifier.test(part) && !leadingZero.test(part);
}

function isVersion(version: string, partial: boolean): boolean {
  const dash = version.indexOf("-");
  const core = (dash === -1 ? version : version.slice(0, dash)).split(".");
  const complete = core.length === 3 && core.every((part) => versionNumber.test(part));
  if (dash !== -1) {
    return (
      complete &&
      version
        .slice(dash + 1)
        .split(".")
        .every(isPrereleaseIdentifier)
    );
  }
  return (
    complete ||
    (partial &&
      core.length <= 3 &&
      core.every((part) => versionNumber.test(part) || wildcard.has(part)))
  );
}

export function isExactSemVer(version: string): boolean {
  return isVersion(version, false);
}

function isComparatorSet(branch: string): boolean {
  const tokens = branch.match(/[^ ]+/gu) ?? [];
  const [first, second, third] = tokens;
  if (first === undefined) return false;
  if (tokens.length === 3 && second === "-" && third !== undefined) {
    return isVersion(first, true) && isVersion(third, true);
  }
  let needsOperand = false;
  for (const token of tokens) {
    const operator = needsOperand ? "" : (comparator.exec(token)?.[0] ?? "");
    if (operator === token) {
      needsOperand = true;
      continue;
    }
    if (!isVersion(token.slice(operator.length), true)) return false;
    needsOperand = false;
  }
  return !needsOperand;
}

function isSemVerRange(spec: string): boolean {
  return spec.split("||").every(isComparatorSet);
}

function isDependencySpec(spec: string): boolean {
  if (spec.startsWith("workspace:")) {
    const selector = spec.slice("workspace:".length);
    return workspaceSelector.has(selector) || isExactSemVer(selector);
  }
  if (spec.startsWith("catalog:")) return catalogSelector.test(spec.slice("catalog:".length));
  return isSemVerRange(spec);
}

function isRegistryPeerAlias(spec: string): boolean {
  if (!spec.startsWith("npm:")) return false;
  const target = spec.slice("npm:".length);
  const separator = target.indexOf("@", 1);
  return (
    separator !== -1 &&
    isPackageName(target.slice(0, separator)) &&
    isSemVerRange(target.slice(separator + 1))
  );
}

async function readOptionalPeers(
  value: unknown,
  pacer: WorkPacer,
): Promise<ReadonlySet<string> | undefined> {
  if (value === undefined) return new KeyedSet();
  if (!Array.isArray(value)) return undefined;
  const entries: readonly unknown[] = value;
  const names = new KeyedSet<string>();
  for (const name of entries) {
    if (typeof name !== "string") return undefined;
    requireShort(name);
    if (!isPackageName(name)) return undefined;
    names.add(name);
    await spendEntry(pacer, name.length);
  }
  return names;
}

async function hasAllowedDependencyMaps(
  fields: JsonObject,
  pacer: WorkPacer,
  metadataOptionalPeers?: ReadonlySet<string>,
): Promise<boolean> {
  for (const key of dependencyMaps) {
    const value = fields.get(key);
    if (value === undefined) continue;
    const allowed = await isSpecMap(
      value,
      pacer,
      (spec, name) =>
        isDependencySpec(spec) ||
        (key === "peerDependencies" &&
          metadataOptionalPeers?.has(name) === true &&
          isRegistryPeerAlias(spec)),
    );
    if (!allowed) return false;
  }
  return true;
}

export async function hasAllowedTupleMetadata(
  fields: JsonObject,
  pacer: WorkPacer,
): Promise<boolean> {
  // A tuple's optional peer alias is metadata, never a fetch source.
  const optionalPeers = await readOptionalPeers(fields.get("optionalPeers"), pacer);
  return (
    optionalPeers !== undefined && (await hasAllowedDependencyMaps(fields, pacer, optionalPeers))
  );
}

async function validateWorkspaceDependencies(
  fields: unknown,
  pacer: WorkPacer,
): Promise<JsonObject> {
  if (!isJsonObject(fields) || !(await hasAllowedDependencyMaps(fields, pacer))) {
    throw new PrepareInputError("Disallowed workspace dependencies");
  }
  return fields;
}

export async function validateLockedWorkspace(value: unknown, pacer: WorkPacer): Promise<void> {
  const fields = await validateWorkspaceDependencies(value, pacer);
  for (const key of fields.keys()) {
    if (!lockedWorkspaceKeys.has(key))
      throw new PrepareInputError("Disallowed lockfile workspace key");
  }
  await readLockedOptionalPeers(fields, pacer);
}

async function readLockedOptionalPeers(
  workspace: JsonObject,
  pacer: WorkPacer,
): Promise<ReadonlySet<string>> {
  const peers = await readOptionalPeers(workspace.get("optionalPeers"), pacer);
  if (peers === undefined) throw new PrepareInputError("Disallowed workspace optional peers");
  return peers;
}

async function readManifestOptionalPeers(
  value: unknown,
  pacer: WorkPacer,
): Promise<ReadonlySet<string>> {
  const names = new KeyedSet<string>();
  if (value === undefined) return names;
  if (!isJsonObject(value)) throw new PrepareInputError("Disallowed workspace optional peers");
  for (const [name, entry] of value) {
    await spendEntry(pacer);
    if (!isJsonObject(entry)) throw new PrepareInputError("Disallowed workspace optional peers");
    const optional = entry.get("optional");
    if (optional !== undefined && typeof optional !== "boolean") {
      throw new PrepareInputError("Disallowed workspace optional peers");
    }
    if (optional !== true) continue;
    requireShort(name);
    if (!isPackageName(name)) throw new PrepareInputError("Disallowed workspace optional peers");
    names.add(name);
    await spendEntry(pacer, name.length);
  }
  return names;
}

async function manifestPeerDependencies(
  value: unknown,
  optionalPeers: ReadonlySet<string>,
  pacer: WorkPacer,
): Promise<JsonObject> {
  if (isJsonObject(value) && optionalPeers.size === 0) return value;
  // Bun supplies a wildcard for an optional peer declared only in peerDependenciesMeta.
  const peers = new KeyedMap<string, unknown>();
  if (isJsonObject(value)) {
    for (const [name, spec] of value) {
      peers.set(name, spec);
      await spendEntry(pacer);
    }
  }
  for (const name of optionalPeers) {
    if (!peers.has(name)) peers.set(name, "*");
    await spendEntry(pacer);
  }
  return peers;
}

export async function validateWorkspaceManifest(
  value: unknown,
  workspace: unknown,
  pacer: WorkPacer,
): Promise<void> {
  const manifest = await validateWorkspaceDependencies(value, pacer);
  const name = manifest.get("name");
  const optionalPeers = await readManifestOptionalPeers(
    manifest.get("peerDependenciesMeta"),
    pacer,
  );
  const effectivePeers = await manifestPeerDependencies(
    manifest.get("peerDependencies"),
    optionalPeers,
    pacer,
  );
  if (
    !isJsonObject(workspace) ||
    (name !== undefined && typeof name !== "string") ||
    name !== workspace.get("name")
  )
    throw workspaceMismatch();
  for (const key of dependencyMaps) {
    const own = key === "peerDependencies" ? effectivePeers : manifest.get(key);
    if (!(await equalEntries(own, workspace.get(key), pacer))) throw workspaceMismatch();
  }
  const lockedPeers = await readLockedOptionalPeers(workspace, pacer);
  if (optionalPeers.size !== lockedPeers.size) throw workspaceMismatch();
  for (const peer of optionalPeers) {
    if (!lockedPeers.has(peer)) throw workspaceMismatch();
    await spendEntry(pacer);
  }
}

function workspaceMismatch(): PrepareInputError {
  return new PrepareInputError("Manifest and lockfile workspace do not match");
}

interface Catalogs {
  readonly catalog: SpecMap;
  readonly named: ReadonlyMap<string, SpecMap>;
}

function disallowedPolicy(): PrepareInputError {
  return new PrepareInputError("Disallowed dependency policy");
}

async function readPolicyMap(value: unknown, pacer: WorkPacer): Promise<SpecMap> {
  if (value === undefined) return new KeyedMap();
  if (!(await isSpecMap(value, pacer, isSemVerRange))) throw disallowedPolicy();
  return value as SpecMap;
}

async function readNamedCatalogs(
  value: unknown,
  pacer: WorkPacer,
): Promise<ReadonlyMap<string, SpecMap>> {
  const catalogs = new KeyedMap<string, SpecMap>();
  if (value === undefined) return catalogs;
  if (!isJsonObject(value)) throw disallowedPolicy();
  for (const [name, entries] of value) {
    catalogs.set(name, await readPolicyMap(entries, pacer));
    await spendEntry(pacer);
  }
  return catalogs;
}

export async function readCatalogs(fields: JsonObject, pacer: WorkPacer): Promise<Catalogs> {
  return {
    catalog: await readPolicyMap(fields.get("catalog"), pacer),
    named: await readNamedCatalogs(fields.get("catalogs"), pacer),
  };
}

async function manifestCatalogs(root: JsonObject, pacer: WorkPacer): Promise<Catalogs> {
  const top = await readCatalogs(root, pacer);
  const workspace = root.get("workspaces");
  if (!isJsonObject(workspace)) return top;
  const nested = await readCatalogs(workspace, pacer);
  // Bun uses the workspace catalog settings as a group, without merging top-level entries.
  return workspace.has("catalog") || workspace.has("catalogs") ? nested : top;
}

async function canonicalManifestOverrides(entries: SpecMap, pacer: WorkPacer): Promise<SpecMap> {
  const overrides = new KeyedMap<string, string>();
  // Bun resolves selector collisions in source order, even for integer-like package names.
  for (const [selector, spec] of entries) {
    const name = selector.replace(/^(?:\*\*\/)+/u, "");
    if (!isPackageName(name)) throw disallowedPolicy();
    overrides.set(name, spec);
    await spendEntry(pacer, selector.length);
  }
  return overrides;
}

export async function readLockedOverrides(
  lock: JsonObject,
  packageNames: ReadonlySet<string>,
  pacer: WorkPacer,
): Promise<SpecMap> {
  if (lock.has("resolutions")) throw disallowedPolicy();
  const overrides = await readPolicyMap(lock.get("overrides"), pacer);
  for (const name of overrides.keys()) {
    if (!packageNames.has(name)) throw disallowedPolicy();
    await spendEntry(pacer);
  }
  return overrides;
}

export async function validateManifestOverrides(
  root: JsonObject,
  locked: SpecMap,
  pacer: WorkPacer,
): Promise<void> {
  const overrides = await readPolicyMap(root.get("overrides"), pacer);
  const resolutions = await readPolicyMap(root.get("resolutions"), pacer);
  const workspace = root.get("workspaces");
  if (isJsonObject(workspace)) {
    await readPolicyMap(workspace.get("overrides"), pacer);
    await readPolicyMap(workspace.get("resolutions"), pacer);
  }
  // Bun uses top-level overrides (even an empty map) in preference to resolutions.
  const selected = root.has("overrides") ? overrides : resolutions;
  const canonical = await canonicalManifestOverrides(selected, pacer);
  if (!(await equalEntries(canonical, locked, pacer))) {
    throw new PrepareInputError("Manifest and lockfile overrides do not match");
  }
}

export async function validateManifestCatalogs(
  root: JsonObject,
  lock: Catalogs,
  pacer: WorkPacer,
): Promise<void> {
  const { catalog, named } = await manifestCatalogs(root, pacer);
  const mismatch = "Manifest and lockfile catalogs do not match";
  if (!(await equalEntries(catalog, lock.catalog, pacer)) || named.size !== lock.named.size) {
    throw new PrepareInputError(mismatch);
  }
  for (const [name, entries] of named) {
    if (!lock.named.has(name) || !(await equalEntries(entries, lock.named.get(name), pacer))) {
      throw new PrepareInputError(mismatch);
    }
    await spendEntry(pacer);
  }
}
