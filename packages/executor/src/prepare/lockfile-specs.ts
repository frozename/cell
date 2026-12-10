import { isRecord, PrepareInputError } from "./types.js";

const dependencyMaps = [
  "dependencies",
  "devDependencies",
  "optionalDependencies",
  "peerDependencies",
];
const versionNumber = /^(?:0|[1-9]\d*)$/u;
const versionIdentifier = /^[\dA-Za-z-]+$/u;
const leadingZero = /^0\d+$/u;
const wildcard = new Set(["x", "X", "*"]);
const workspaceSelector = new Set(["*", "^", "~"]);
const comparator = /^(?:[<>]=?|[=~^])/u;
const catalogSelector = /^[\w.-]*$/u;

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

export function hasCaseCollision(keys: readonly string[]): boolean {
  return new Set(keys.map((key) => key.toLowerCase())).size !== keys.length;
}

type SpecMap = Readonly<Record<string, string>>;

function isSpecMap(value: unknown, isAllowed: (spec: string) => boolean): value is SpecMap {
  return (
    isRecord(value) &&
    !hasCaseCollision(Object.keys(value)) &&
    Object.values(value).every((spec) => typeof spec === "string" && isAllowed(spec))
  );
}

export function hasAllowedDependencyMaps(fields: Record<string, unknown>): boolean {
  return dependencyMaps.every((key) => {
    const value = fields[key];
    return value === undefined || isSpecMap(value, isDependencySpec);
  });
}

export function validateWorkspaceDependencies(fields: unknown): void {
  if (!isRecord(fields) || !hasAllowedDependencyMaps(fields)) {
    throw new PrepareInputError("Disallowed workspace dependencies");
  }
}

function equalEntries(left: unknown, right: unknown): boolean {
  const entries = isRecord(left) ? Object.entries(left) : [];
  const other = isRecord(right) ? right : {};
  return (
    entries.length === Object.keys(other).length &&
    entries.every(([key, spec]) => Object.hasOwn(other, key) && other[key] === spec)
  );
}

export function validateWorkspaceManifest(
  manifest: Record<string, unknown>,
  workspace: unknown,
): void {
  validateWorkspaceDependencies(manifest);
  const name = manifest["name"];
  if (
    !isRecord(workspace) ||
    (name !== undefined && typeof name !== "string") ||
    name !== workspace["name"] ||
    !dependencyMaps.every((key) => equalEntries(manifest[key], workspace[key]))
  ) {
    throw new PrepareInputError("Manifest and lockfile workspace do not match");
  }
}

interface Catalogs {
  readonly catalog: SpecMap;
  readonly named: ReadonlyMap<string, SpecMap>;
}

function readPolicyMap(value: unknown): SpecMap {
  if (value === undefined) return {};
  if (!isSpecMap(value, isSemVerRange)) throw new PrepareInputError("Disallowed dependency policy");
  return value;
}

function readNamedCatalogs(value: unknown): ReadonlyMap<string, SpecMap> {
  if (value === undefined) return new Map();
  if (!isRecord(value)) throw new PrepareInputError("Disallowed dependency policy");
  return new Map(Object.entries(value).map(([name, entries]) => [name, readPolicyMap(entries)]));
}

export function readPolicyFields(fields: Record<string, unknown>): Catalogs {
  readPolicyMap(fields["overrides"]);
  readPolicyMap(fields["resolutions"]);
  return {
    catalog: readPolicyMap(fields["catalog"]),
    named: readNamedCatalogs(fields["catalogs"]),
  };
}

function manifestCatalogs(root: Record<string, unknown>): Catalogs {
  const top = readPolicyFields(root);
  const workspace = root["workspaces"];
  if (!isRecord(workspace)) return top;
  const nested = readPolicyFields(workspace);
  // Bun uses the workspace catalog settings as a group, without merging top-level entries.
  return Object.hasOwn(workspace, "catalog") || Object.hasOwn(workspace, "catalogs") ? nested : top;
}

export function validateManifestCatalogs(root: Record<string, unknown>, lock: Catalogs): void {
  const { catalog, named } = manifestCatalogs(root);
  if (!equalEntries(catalog, lock.catalog) || named.size !== lock.named.size) {
    throw new PrepareInputError("Manifest and lockfile catalogs do not match");
  }
  for (const [name, entries] of named) {
    if (!lock.named.has(name) || !equalEntries(entries, lock.named.get(name))) {
      throw new PrepareInputError("Manifest and lockfile catalogs do not match");
    }
  }
}
