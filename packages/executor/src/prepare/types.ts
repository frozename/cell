import type { CacheKey } from "@cell/contract";

import { KeyedMap } from "@cell/contract/untrusted";

export type PrepareNetwork = "none" | "registry";

export interface CacheTuple {
  readonly client: string;
  readonly namespace: string;
  readonly cacheKey: CacheKey;
}

export interface DependencyInputs {
  readonly lockfile: { readonly name: "bun.lock" | "bun.lockb"; readonly bytes: Uint8Array } | null;
  readonly rootManifest: Uint8Array | null;
  readonly members: readonly { readonly path: string; readonly manifest: Uint8Array }[];
  /** UTF-8 patch files use LF only; CR and CRLF are rejected in v1. */
  readonly patches: readonly { readonly path: string; readonly bytes: Uint8Array }[];
}

export interface ValidatedInputs {
  readonly lockfile: { readonly name: "bun.lock"; readonly bytes: Uint8Array };
  readonly rootManifest: Uint8Array;
  readonly members: DependencyInputs["members"];
  readonly patches: readonly {
    readonly key: string;
    readonly path: string;
    readonly bytes: Uint8Array;
  }[];
}

export interface DependencyViews {
  readonly namespace: string;
  readonly cacheKey: CacheKey;
  /**
   * The manifest digest the cache store recorded for the entry when it was exposed. Prepare always
   * sets it; a view without it is not cached by the check-result cache.
   */
  readonly manifestSha256?: string;
  readonly members: readonly string[];
}

export type EntryCheck = "valid" | "absent" | "corrupt";

/** A storage owner's proof of an exact, independently removable publication. */
export interface DependencyCachePublication {
  readonly owner: string;
  readonly generation: string;
}

export type FillOutcome =
  | {
      ok: true;
      manifestSha256: string;
      bytes: number;
      inodes: number;
      publication?: DependencyCachePublication;
    }
  | { ok: false; reason: "build_failed" | "aborted" | "unavailable" | "quota"; detail: string };

export interface DependencyPreparer {
  readonly platform: { readonly imageDigest: string; readonly os: "linux"; readonly arch: string };
  readonly registryIdentity: string;
  readonly registryOrigins: readonly string[];
  readonly fetchPermitted: boolean;
  readInputs(signal: AbortSignal): Promise<DependencyInputs>;
  checkEntry(t: CacheTuple, manifestSha256: string, depth: "fast" | "full"): Promise<EntryCheck>;
  discard(t: CacheTuple): Promise<void>;
  suspend(): Promise<void>;
  fill(t: CacheTuple, inputs: ValidatedInputs, signal: AbortSignal): Promise<FillOutcome>;
  expose(views: DependencyViews | null): Promise<void>;
  /** Reports only mounted views. Returns null after suspend until expose succeeds. */
  currentViews(): DependencyViews | null;
}

export interface DependencyCacheStore {
  /** False means the tuple is fenced. Undefined means retention is disabled. */
  pin?(t: CacheTuple, leaseId: string): DependencyPreparePin | false | undefined;
  quarantinedUntil(t: CacheTuple, nowS: number): number | undefined;
  quarantine(t: CacheTuple, untilS: number, reason: string): void;
  entry(t: CacheTuple): { manifestSha256: string } | undefined;
  recordEntry(
    t: CacheTuple,
    s: { manifestSha256: string; bytes: number; inodes: number },
    nowS: number,
    publication?: DependencyCachePublication,
  ): void;
  touch(t: CacheTuple, nowS: number): void;
  removeEntry(t: CacheTuple): void;
  setView(leaseId: string, v: (CacheTuple & { members: readonly string[] }) | null): void;
}

export interface DependencyPreparePin {
  /** Keep the current pin as the mounted reference and retire earlier references for this unit. */
  publishView(members: readonly string[]): void;
  /** Valid only when this attempt proved it left no new view. */
  release(): void;
}

export class PrepareInputError extends Error {}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * A parsed JSON object. It is a map because the engine keeps integer-like names of an ordinary
 * object sorted and apart, so that listing a large one takes one long step. A map is read one
 * entry at a time, in source order.
 */
export type JsonObject = ReadonlyMap<string, unknown>;

export function isJsonObject(value: unknown): value is JsonObject {
  return value instanceof KeyedMap;
}

const largestArrayIndex = 2 ** 32 - 2;

/** The number a name stands for if an ordinary object lists it before other names. */
function arrayIndex(name: string): number | undefined {
  if (!/^(?:0|[1-9]\d{0,9})$/u.test(name)) return undefined;
  const index = Number(name);
  return index <= largestArrayIndex ? index : undefined;
}

/**
 * The entries in the order an ordinary object lists them, integer-like names first, for errors
 * and results that follow it. It is one step, so the caller limits the size first.
 */
export function objectEntries(object: JsonObject): [string, unknown][] {
  const indexed: { readonly index: number; readonly entry: [string, unknown] }[] = [];
  const named: [string, unknown][] = [];
  for (const entry of object) {
    const index = arrayIndex(entry[0]);
    if (index === undefined) named.push(entry);
    else indexed.push({ index, entry });
  }
  indexed.sort((left, right) => left.index - right.index);
  return [...indexed.map(({ entry }) => entry), ...named];
}
