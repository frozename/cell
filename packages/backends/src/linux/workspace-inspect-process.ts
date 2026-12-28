import type { InspectedEntry } from "@cell/executor";

import { SyncPlanResponseSchema } from "@cell/contract";
import { KeyedSet } from "@cell/contract/untrusted";
import {
  checkedInspection,
  SyncLeaseInvalid,
  SyncQuota,
  SyncReject,
  SyncUnavailable,
  WorkPacer,
} from "@cell/executor";

import type { CommandRequest, CommandResult } from "./process.js";

import { jsonReader, jsonValue } from "./untrusted-json.js";
import { checkWorkspaceLease } from "./workspace-helper-process.js";
import { batchExit, inspectionOutputMaxBytes, maxBatchEntries } from "./workspace-protocol.js";

function validPath(path: unknown): path is string {
  return SyncPlanResponseSchema.shape.remove.safeParse([path]).success;
}

function integer(value: unknown, max = Number.MAX_SAFE_INTEGER): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= max;
}

function file(
  row: Record<string, unknown>,
  keys: string,
  path: string,
  mode: number,
  mtimeNs: bigint,
): InspectedEntry {
  const { size, sha256 } = row;
  if (
    row["type"] !== "file" ||
    keys !== "mode,mtimeNs,path,sha256,size,type" ||
    !integer(size) ||
    typeof sha256 !== "string" ||
    !/^[0-9a-f]{64}$/.test(sha256)
  )
    throw new SyncReject();
  return { path, type: "file", mode, mtimeNs, size, sha256 };
}

export function entry(value: unknown): InspectedEntry {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new SyncReject();
  const row = value as Record<string, unknown>;
  const { path, type, mode, link } = row;
  if (!validPath(path)) throw new SyncReject();
  const keys = Object.keys(row).sort().join(",");
  if (type === "other" && keys === "path,type") return { path, type };
  const ns = row["mtimeNs"];
  if (typeof ns !== "string" || !/^(?:0|-?[1-9][0-9]{0,27})$/.test(ns)) throw new SyncReject();
  const mtimeNs = BigInt(ns);
  if (type === "symlink" && keys === "link,mtimeNs,path,type" && typeof link === "string")
    return { path, type, link, mtimeNs };
  if (!integer(mode, 0o7777)) throw new SyncReject();
  if (type === "directory" && keys === "mode,mtimeNs,path,type")
    return { path, type, mode, mtimeNs };
  return file(row, keys, path, mode, mtimeNs);
}

const lineFeed = 10;
/** What parsing a row costs for each of its bytes. */
const rowCostPerByte = 4;
const rowStepBytes = 256 * 1024;
const rowShape = {
  names: ["path", "type", "mode", "mtimeNs", "size", "sha256", "link", "node", "empty"],
  depth: 1,
};

async function parsedRow<T>(
  bytes: Uint8Array,
  parse: (value: unknown) => T,
  pacer: WorkPacer,
): Promise<T> {
  const reader = jsonReader(bytes, rowShape);
  while (reader.step(rowStepBytes) === undefined) await pacer.spend(rowCostPerByte * rowStepBytes);
  try {
    return parse(jsonValue(reader));
  } catch {
    throw new SyncReject();
  }
}

/**
 * The rows of an inspection, one JSON text a line, each checked with `parse`. The event loop is
 * yielded between rows and within a long one, and `pacer` ends the work early by throwing at a yield.
 */
export async function parseInspectionRows<T extends { readonly path: string }>(
  bytes: Uint8Array,
  parse: (value: unknown) => T,
  pacer: WorkPacer,
): Promise<T[]> {
  const entries: T[] = [];
  const paths = new KeyedSet<string>();
  for (let start = 0; start < bytes.length;) {
    const end = bytes.indexOf(lineFeed, start);
    if (end === -1 || entries.length === maxBatchEntries) throw new SyncReject();
    const row = await parsedRow(bytes.subarray(start, end), parse, pacer);
    if (paths.has(row.path)) throw new SyncReject();
    paths.add(row.path);
    entries.push(row);
    await pacer.spend(rowCostPerByte * (end - start));
    start = end + 1;
  }
  return checkedInspection(entries);
}

async function inspectResult<T extends { readonly path: string }>(
  result: CommandResult,
  parse: (value: unknown) => T,
  signal: AbortSignal,
): Promise<T[]> {
  if (result.outputLimitReached) throw new SyncQuota();
  if (result.timedOut) throw new SyncUnavailable("Linux workspace inspection timed out");
  if (result.code === batchExit.reject) throw new SyncReject();
  if (result.code === batchExit.quota) throw new SyncQuota();
  if (result.code === batchExit.cancelled) throw new SyncLeaseInvalid();
  if (result.code !== 0) throw new SyncUnavailable("Linux workspace inspection failed");
  const pacer = new WorkPacer(() => {
    checkWorkspaceLease(signal);
  });
  return await parseInspectionRows(result.stdout, parse, pacer);
}

/** Run a helper inspection action and check each row it reports with parse. */
export async function runInspectionAction<T extends { readonly path: string }>(
  request: CommandRequest,
  run: (request: CommandRequest) => Promise<CommandResult>,
  timeoutMs: number,
  signal: AbortSignal,
  parse: (value: unknown) => T,
): Promise<T[]> {
  const result = await run({
    ...request,
    timeoutMs,
    outputMaxBytes: inspectionOutputMaxBytes,
    signal,
  }).catch((cause: unknown) => {
    checkWorkspaceLease(signal);
    throw new SyncUnavailable("Linux workspace inspection failed", { cause });
  });
  checkWorkspaceLease(signal);
  return await inspectResult(result, parse, signal);
}

export async function runWorkspaceInspection(
  request: CommandRequest,
  run: (request: CommandRequest) => Promise<CommandResult>,
  timeoutMs: number,
  signal: AbortSignal,
): Promise<InspectedEntry[]> {
  return await runInspectionAction(request, run, timeoutMs, signal, entry);
}
