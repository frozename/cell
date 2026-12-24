import { MAX_TRANSFER_BYTES } from "@cell/contract";

/** The single ref a `git-in` bundle may advertise (sandbox-v1 section 4.5). */
export const GIT_IN_REF = "refs/cell/git-in";

export type GitImportRefusalReason =
  | "bundle-header"
  | "bundle-capability"
  | "bundle-prerequisite"
  | "bundle-ref"
  | "pack-header"
  | "oversized"
  | "resource-limit"
  | "integrity"
  | "unsafe-entry"
  | "denied-path"
  | "secret-content";

export class GitImportRefusal extends Error {
  readonly reason: GitImportRefusalReason;

  constructor(reason: GitImportRefusalReason) {
    super("Git bundle refused: " + reason);
    this.reason = reason;
    this.name = "GitImportRefusal";
  }
}

export interface GitImportLimits {
  readonly maxBundleBytes: number;
  readonly maxHeaderBytes: number;
  readonly maxObjects: number;
  readonly maxEntries: number;
  readonly maxBlobBytes: number;
  readonly maxExpandedBytes: number;
  readonly maxPathBytes: number;
}

export const DEFAULT_GIT_IMPORT_LIMITS: GitImportLimits = Object.freeze({
  maxBundleBytes: MAX_TRANSFER_BYTES,
  maxHeaderBytes: 65_536,
  maxObjects: 1_000_000,
  maxEntries: 100_000,
  maxBlobBytes: 64 * 1024 * 1024,
  maxExpandedBytes: MAX_TRANSFER_BYTES,
  maxPathBytes: 4096,
});

export type GitObjectFormat = "sha1" | "sha256";

export interface ParsedGitBundle {
  readonly format: GitObjectFormat;
  readonly head: string;
  readonly pack: Uint8Array;
  readonly objects: number;
}

export function parseGitBundle(
  bytes: Uint8Array,
  head: string,
  limits: GitImportLimits,
): ParsedGitBundle {
  return { format: "sha1", head, pack: bytes, objects: limits.maxObjects };
}
