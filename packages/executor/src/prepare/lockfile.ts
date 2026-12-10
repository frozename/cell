import { createHash } from "node:crypto";

import { parseLockfileJson } from "./lockfile-json.js";
import { isDeclaredMember, parseMemberPatterns } from "./members.js";
import {
  type DependencyInputs,
  isRecord,
  PrepareInputError,
  type ValidatedInputs,
} from "./types.js";

export interface LockfileCandidates {
  readonly text?: Uint8Array;
  readonly binary?: Uint8Array;
}

export interface DependencyInputLimits {
  readonly lockfileBytes: number;
  readonly manifestBytes: number;
  readonly memberCount: number;
}

export const DEFAULT_DEPENDENCY_INPUT_LIMITS: Readonly<DependencyInputLimits> = Object.freeze({
  lockfileBytes: 32 * 1024 * 1024,
  manifestBytes: 1024 * 1024,
  memberCount: 512,
});

export function selectLockfile(
  { text, binary }: LockfileCandidates,
  digest: string,
  maxBytes = DEFAULT_DEPENDENCY_INPUT_LIMITS.lockfileBytes,
): ValidatedInputs["lockfile"] {
  const bytes = text ?? binary;
  if (bytes === undefined) throw new PrepareInputError("Lockfile is missing");
  checkLockfileSize(bytes, maxBytes);
  if (createHash("sha256").update(bytes).digest("hex") !== digest) {
    throw new PrepareInputError("Lockfile digest does not match");
  }
  if (text === undefined) throw new PrepareInputError("binary lockfile unsupported");
  return { name: "bun.lock", bytes: text };
}

interface BunLock {
  readonly lockfileVersion: 1 | 2;
  readonly workspaces: Readonly<Record<string, unknown>>;
  readonly packages: Readonly<Record<string, unknown>>;
}

const allowedKeys = new Set([
  "lockfileVersion",
  "configVersion",
  "workspaces",
  "packages",
  "overrides",
  "catalog",
  "catalogs",
  "trustedDependencies",
]);
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

function parseBytes<T>(bytes: Uint8Array, message: string, parse: (text: string) => T): T {
  try {
    return parse(decoder.decode(bytes));
  } catch {
    throw new PrepareInputError(message);
  }
}

function checkLockfileSize(bytes: Uint8Array, maxBytes: number): void {
  if (bytes.byteLength > maxBytes) throw new PrepareInputError("Lockfile exceeds size limit");
}

export function parseBunLock(
  bytes: Uint8Array,
  maxBytes = DEFAULT_DEPENDENCY_INPUT_LIMITS.lockfileBytes,
): BunLock {
  checkLockfileSize(bytes, maxBytes);
  const { value: lock, versionToken } = parseBytes(
    bytes,
    "Invalid Bun lockfile",
    parseLockfileJson,
  );
  if (!isRecord(lock)) throw new PrepareInputError("Invalid Bun lockfile");
  const { lockfileVersion, configVersion, workspaces, packages } = lock;
  // Bun 1.4.3 writes v2 with the same workspace, package and config shapes checked here as v1.
  if (
    (lockfileVersion !== 1 && lockfileVersion !== 2) ||
    versionToken !== String(lockfileVersion)
  ) {
    throw new PrepareInputError("Unsupported Bun lockfile version");
  }
  if (configVersion !== undefined && configVersion !== 1) {
    throw new PrepareInputError("Unsupported Bun config version");
  }
  if (Object.keys(lock).some((key) => !allowedKeys.has(key))) {
    throw new PrepareInputError("Unsupported Bun lockfile key");
  }
  if (!isRecord(workspaces) || !isRecord(packages))
    throw new PrepareInputError("Invalid Bun lockfile");
  return { ...lock, lockfileVersion, workspaces, packages };
}

const versionNumber = /^(?:0|[1-9]\d*)$/u;
const versionIdentifier = /^[\dA-Za-z-]+$/u;
const leadingZero = /^0\d+$/u;
const packageComponent = /^[\w.~-]+$/u;
const sha512 = /^sha512-[\dA-Za-z+/]{86}==$/u;

function isExactSemVer(version: string): boolean {
  const [release = "", build, extra] = version.split("+");
  if (
    extra !== undefined ||
    (build !== undefined && !build.split(".").every(isVersionIdentifier))
  ) {
    return false;
  }
  const dash = release.indexOf("-");
  const core = (dash === -1 ? release : release.slice(0, dash)).split(".");
  if (core.length !== 3 || !core.every((part) => versionNumber.test(part))) return false;
  return (
    dash === -1 ||
    release
      .slice(dash + 1)
      .split(".")
      .every(isPrereleaseIdentifier)
  );
}

function isVersionIdentifier(part: string): boolean {
  return versionIdentifier.test(part);
}

function isPrereleaseIdentifier(part: string): boolean {
  return isVersionIdentifier(part) && !leadingZero.test(part);
}

function isPackageComponent(part: string): boolean {
  return (
    !part.startsWith(".") && part.toLowerCase() !== "node_modules" && packageComponent.test(part)
  );
}

function isPackageName(name: string): boolean {
  if (!name.startsWith("@")) return isPackageComponent(name);
  const parts = name.slice(1).split("/");
  return parts.length === 2 && parts.every(isPackageComponent);
}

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
  const url = URL.parse(value);
  const unscopedName = name.slice(name.lastIndexOf("/") + 1);
  return (
    url !== null &&
    (url.protocol === "http:" || url.protocol === "https:") &&
    origins.has(url.origin) &&
    value === `${url.origin}/${name}/-/${unscopedName}-${version}.tgz`
  );
}

function isRegistryTuple(
  tuple: readonly unknown[],
  name: string,
  version: string,
  origins: ReadonlySet<string>,
): boolean {
  const [, registry, metadata, integrity] = tuple;
  return (
    tuple.length === 4 &&
    isExactSemVer(version) &&
    isAllowedRegistry(registry, name, version, origins) &&
    isRecord(metadata) &&
    typeof integrity === "string" &&
    sha512.test(integrity)
  );
}

function isAllowedTuple(
  key: string,
  value: unknown,
  members: ReadonlySet<string>,
  origins: ReadonlySet<string>,
): boolean {
  if (!Array.isArray(value)) return false;
  const tuple: readonly unknown[] = value;
  const [resolution] = tuple;
  if (typeof resolution !== "string") return false;
  const separator = resolution.indexOf("@", 1);
  if (separator === -1) return false;
  const name = resolution.slice(0, separator);
  if (!isPackageName(name) || !matchesPackageKey(key, name)) return false;
  const version = resolution.slice(separator + 1);
  if (version.startsWith("workspace:")) {
    return tuple.length === 1 && members.has(version.slice("workspace:".length));
  }
  return isRegistryTuple(tuple, name, version, origins);
}

export function validateLockfilePolicy(
  lock: BunLock,
  members: readonly string[],
  registryOrigins: readonly string[],
): void {
  const memberSet = new Set(members);
  const lockMembers = Object.keys(lock.workspaces).filter((name) => name !== "");
  if (lockMembers.length !== memberSet.size || lockMembers.some((path) => !memberSet.has(path))) {
    throw new PrepareInputError("Lockfile workspace members do not match");
  }
  const origins = new Set(registryOrigins);
  for (const [key, tuple] of Object.entries(lock.packages)) {
    if (!isAllowedTuple(key, tuple, memberSet, origins)) {
      throw new PrepareInputError("Disallowed lockfile package");
    }
  }
}

function parseManifest(bytes: Uint8Array, maxBytes: number): Record<string, unknown> {
  if (bytes.byteLength > maxBytes) throw new PrepareInputError("Manifest exceeds size limit");
  const value = parseBytes<unknown>(bytes, "Invalid package.json", JSON.parse);
  if (!isRecord(value)) throw new PrepareInputError("Invalid package.json");
  return value;
}

function validateMembers(
  members: DependencyInputs["members"],
  patterns: readonly string[],
  limits: DependencyInputLimits,
): DependencyInputs["members"] {
  if (members.length > limits.memberCount)
    throw new PrepareInputError("Too many workspace members");
  const seen = new Set<string>();
  for (const { path, manifest } of members) {
    if (!isDeclaredMember(path, patterns))
      throw new PrepareInputError("Undeclared workspace member");
    if (seen.has(path)) throw new PrepareInputError("Duplicate workspace member");
    seen.add(path);
    parseManifest(manifest, limits.manifestBytes);
  }
  return members.toSorted((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

function candidates(selected: DependencyInputs["lockfile"]): LockfileCandidates {
  if (selected === null) return {};
  return selected.name === "bun.lock" ? { text: selected.bytes } : { binary: selected.bytes };
}

export function validateDependencyInputs(
  inputs: DependencyInputs,
  digest: string,
  origins: readonly string[],
  overrides?: Partial<DependencyInputLimits>,
): ValidatedInputs {
  const limits = { ...DEFAULT_DEPENDENCY_INPUT_LIMITS, ...overrides };
  const lockfile = selectLockfile(candidates(inputs.lockfile), digest, limits.lockfileBytes);
  const { rootManifest } = inputs;
  if (rootManifest === null) throw new PrepareInputError("Root package.json is missing");
  const root = parseManifest(rootManifest, limits.manifestBytes);
  if (Object.hasOwn(root, "patchedDependencies")) {
    throw new PrepareInputError("Patched dependencies are unsupported");
  }
  const members = validateMembers(inputs.members, parseMemberPatterns(root["workspaces"]), limits);
  const lock = parseBunLock(lockfile.bytes, limits.lockfileBytes);
  validateLockfilePolicy(
    lock,
    members.map(({ path }) => path),
    origins,
  );
  return { lockfile, rootManifest, members };
}
