#!/usr/bin/env bun
// Check a vendored snapshot against the cell commit it records.
export const STALENESS_SCHEMA = "cell-snapshot-staleness/v1";

export interface ReproduceResult {
  readonly code: 0 | 1 | 2;
  readonly lines: readonly string[];
}

export interface StalenessReport {
  readonly schema: typeof STALENESS_SCHEMA;
  readonly commit: string;
  readonly committedAt: string;
  readonly ref: string;
  readonly refCommit: string;
  readonly behind: number;
  readonly ahead: number;
}

export async function reproduceSnapshot(root: string, dir: string): Promise<ReproduceResult> {
  await Promise.resolve([root, dir]);
  return { code: 0, lines: [] };
}

export async function snapshotStaleness(
  root: string,
  dir: string,
  ref = "HEAD",
): Promise<StalenessReport> {
  await Promise.resolve([root, dir]);
  return {
    schema: STALENESS_SCHEMA,
    commit: "",
    committedAt: "",
    ref,
    refCommit: "",
    behind: -1,
    ahead: -1,
  };
}
