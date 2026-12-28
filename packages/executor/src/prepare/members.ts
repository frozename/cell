import { KeyedSet } from "@cell/contract/untrusted";

import { isJsonObject, isRecord, type JsonObject, PrepareInputError } from "./types.js";

export interface MemberDirectory {
  readonly name: string;
  readonly directory: boolean;
  readonly regularManifest: boolean;
}

/** Lists direct children of a confined, no-follow directory. The empty parent is the workspace root. */
export type ListDirectories = (parent: string) => readonly MemberDirectory[];

const outsidePattern = /[^A-Za-z0-9._@*/-]/u;
const unsafeSegment = /(?:^|\/)\.{0,2}(?:\/|$)/u;

/**
 * Whether every segment is literal, but for a final star. It searches the whole pattern without
 * splitting it, so that a long one costs no more than reading it.
 */
function isPattern(pattern: string): boolean {
  if (outsidePattern.test(pattern) || unsafeSegment.test(pattern)) return false;
  const star = pattern.indexOf("*");
  return star === -1 || pattern === "*" || (star === pattern.length - 1 && pattern.endsWith("/*"));
}

function isLiteralSegment(segment: string): boolean {
  return segment !== "." && segment !== ".." && /^[A-Za-z0-9._@-]+$/u.test(segment);
}

export function isVisibleSegment(segment: string): boolean {
  return (
    isLiteralSegment(segment) &&
    !segment.startsWith(".") &&
    segment.toLowerCase() !== "node_modules"
  );
}

function requirePattern(pattern: string): void {
  if (!isPattern(pattern)) throw new PrepareInputError("Invalid workspace pattern");
}

/** Distinct patterns a workspaces declaration may hold, unless the caller sets another limit. */
export const DEFAULT_PATTERN_COUNT = 1024;

/**
 * `workspaces` is the root manifest's field, as this package or `JSON.parse` reads it. Returns the
 * distinct patterns in the order they are first declared; a repeated one adds nothing.
 */
export function parseMemberPatterns(
  workspaces: unknown,
  maxPatterns = DEFAULT_PATTERN_COUNT,
): string[] {
  if (workspaces === undefined) return [];
  const values = isRecord(workspaces) ? workspacePackages(workspaces) : workspaces;
  if (!Array.isArray(values)) throw new PrepareInputError("Invalid workspaces declaration");
  const patterns = new KeyedSet<string>();
  for (const pattern of values as readonly unknown[]) {
    if (typeof pattern !== "string") throw new PrepareInputError("Invalid workspace pattern");
    if (patterns.has(pattern)) continue;
    requirePattern(pattern);
    if (patterns.size === maxPatterns) throw new PrepareInputError("Too many workspace patterns");
    patterns.add(pattern);
  }
  return [...patterns];
}

const workspaceKeys = new Set(["packages", "overrides", "resolutions", "catalog", "catalogs"]);

function workspacePackages(workspaces: JsonObject | Record<string, unknown>): unknown {
  const keyed = isJsonObject(workspaces);
  for (const key of keyed ? workspaces.keys() : Object.keys(workspaces)) {
    if (!workspaceKeys.has(key)) throw new PrepareInputError("Invalid workspaces declaration");
  }
  return keyed ? workspaces.get("packages") : workspaces["packages"];
}

function memberNameMatches(name: string, target: string): boolean {
  return isVisibleSegment(name) && (target === "*" || name === target);
}

export function expandMembers(
  patterns: readonly string[],
  list: ListDirectories,
): ReadonlySet<string> {
  const members = new KeyedSet<string>();
  for (const pattern of patterns) {
    requirePattern(pattern);
    const segments = pattern.split("/");
    const target = segments.at(-1) ?? "";
    const parents = segments.slice(0, -1);
    if (!parents.every(isVisibleSegment)) continue;
    const parent = parents.join("/");
    for (const entry of list(parent)) {
      if (entry.directory && entry.regularManifest && memberNameMatches(entry.name, target)) {
        members.add([...parents, entry.name].join("/"));
      }
    }
  }
  return members;
}

export function isDeclaredMember(path: string, patterns: ReadonlySet<string>): boolean {
  const segments = path.split("/");
  if (!segments.every(isVisibleSegment)) return false;
  const base = segments.slice(0, -1).join("/");
  const glob = base === "" ? "*" : base + "/*";
  return patterns.has(path) || patterns.has(glob);
}
