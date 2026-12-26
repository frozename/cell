import type { ManifestEntry } from "@cell/contract";

import { SyncPlanResponseSchema } from "@cell/contract";
import { SyncQuota, SyncReject, type WorkPacer } from "@cell/executor";

import { maxBatchEntries, maxHeaderBytes } from "./workspace-protocol.js";

type WantedFile = Pick<ManifestEntry, "path" | "size">;

/** The event loop is yielded between files; `pacer` ends the work early by throwing at a yield. */
export async function encodeWantedFiles(
  wanted: readonly WantedFile[],
  pacer: WorkPacer,
): Promise<Uint8Array> {
  if (wanted.length > maxBatchEntries) throw new SyncQuota();
  const chunks: Buffer[] = [Buffer.from("[")];
  let bytes = 2;
  for (const { path, size } of wanted) {
    if (path.length > maxHeaderBytes - bytes) throw new SyncQuota();
    const chunk = Buffer.from(`${chunks.length === 1 ? "" : ","}${JSON.stringify({ path, size })}`);
    bytes += chunk.length;
    if (bytes > maxHeaderBytes) throw new SyncQuota();
    chunks.push(chunk);
    await pacer.spend(0);
  }
  chunks.push(Buffer.from("]"));
  return Buffer.concat(chunks, bytes);
}

async function readHeader(
  stream: ReadableStream<Uint8Array> = Bun.stdin.stream(),
): Promise<Buffer | undefined> {
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  for await (const chunk of stream) {
    bytes += chunk.byteLength;
    if (bytes > maxHeaderBytes) throw new SyncQuota();
    chunks.push(chunk);
  }
  return bytes === 0 ? undefined : Buffer.concat(chunks, bytes);
}

function decodeHeader(header: Buffer): unknown {
  try {
    return JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(header));
  } catch {
    throw new SyncReject();
  }
}

/** The revalidate-adopt input: the donor's managed views, which the walk's verdict needs. */
export function encodeManagedViews(managedViews: readonly string[]): Uint8Array | undefined {
  const input = new TextEncoder().encode(JSON.stringify({ managedViews }));
  return input.byteLength > maxHeaderBytes ? undefined : input;
}

/**
 * Reads the revalidate-adopt input. A missing or malformed list fails closed before the walk:
 * judging without the views would taint every member view mount point, and judging with a
 * guessed list could accept a member node_modules no view manages.
 */
export async function readManagedViews(
  stream: ReadableStream<Uint8Array>,
): Promise<readonly string[]> {
  const header = await readHeader(stream);
  if (header === undefined) throw new SyncReject();
  const value = decodeHeader(header);
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new SyncReject();
  const { managedViews } = value as Record<string, unknown>;
  if (
    Object.keys(value).length !== 1 ||
    !Array.isArray(managedViews) ||
    managedViews.length > maxBatchEntries
  )
    throw new SyncReject();
  const views: unknown[] = managedViews;
  if (!views.every((view): view is string => typeof view === "string")) throw new SyncReject();
  return views;
}

function wantedFile(value: unknown): WantedFile {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new SyncReject();
  const { path, size } = value as Record<string, unknown>;
  if (
    Object.keys(value).length !== 2 ||
    typeof path !== "string" ||
    !SyncPlanResponseSchema.shape.remove.safeParse([path]).success ||
    typeof size !== "number" ||
    !Number.isSafeInteger(size) ||
    size < 0
  )
    throw new SyncReject();
  return { path, size };
}

export async function readWantedFiles(): Promise<ReadonlyMap<string, number> | undefined> {
  const header = await readHeader();
  if (header === undefined) return undefined;
  const value = decodeHeader(header);
  if (!Array.isArray(value)) throw new SyncReject();
  if (value.length > maxBatchEntries) throw new SyncQuota();
  const files = new Map<string, number>();
  for (const row of value as unknown[]) {
    const { path, size } = wantedFile(row);
    if (files.has(path)) throw new SyncReject();
    files.set(path, size);
  }
  return files;
}
