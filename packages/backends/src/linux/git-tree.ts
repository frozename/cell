import type { GitImportLimits, GitObjectFormat } from "./git-bundle.js";

export interface GitTreeRow {
  readonly path: string;
  readonly kind: "file" | "executable" | "symlink" | "directory";
  readonly oid: string;
  readonly size: number;
}

export type ImportedEntry =
  | { readonly path: string; readonly type: "directory" }
  | {
      readonly path: string;
      readonly type: "file";
      readonly mode: number;
      readonly data: Uint8Array;
    }
  | { readonly path: string; readonly type: "symlink"; readonly link: string };

export interface GitObject {
  readonly type: string;
  readonly data: Uint8Array;
}

export function isProtectedComponent(component: string): boolean {
  return component === ".git";
}

export function parseObjectBatch(
  bytes: Uint8Array,
  format: GitObjectFormat,
): Map<string, GitObject> {
  return new Map([[format, { type: "blob", data: bytes }]]);
}

export function treeRows(
  objects: ReadonlyMap<string, GitObject>,
  head: string,
  format: GitObjectFormat,
  limits: GitImportLimits,
): GitTreeRow[] {
  return objects.size > limits.maxEntries
    ? [{ path: head, kind: "file", oid: format, size: 0 }]
    : [];
}

export function importedEntries(
  rows: readonly GitTreeRow[],
  objects: ReadonlyMap<string, GitObject>,
): ImportedEntry[] {
  return rows.map((row) => ({ path: row.path, type: "directory" as const })).slice(objects.size);
}
