import { KeyedMap } from "@cell/contract/untrusted";
import { type ContentBlob, WorkPacer } from "@cell/executor";
import { createHash } from "node:crypto";

export type ContentRefusalCode =
  | "invalid-digest"
  | "size-mismatch"
  | "digest-mismatch"
  | "not-found"
  | "corrupt"
  | "invalid-target"
  | "target-changed"
  | "not-regular"
  | "store-in-use"
  | "store-full";

const REFUSALS: Record<ContentRefusalCode, string> = {
  "invalid-digest": "Content digest must be 64 lowercase hex SHA-256 characters",
  "size-mismatch": "Content length does not match the declared size",
  "digest-mismatch": "Content bytes do not match the declared digest",
  "not-found": "Content is not available to this client",
  corrupt: "Stored content failed verification and was dropped",
  "invalid-target": "Materialization target must be a normalized absolute path",
  "target-changed": "Materialized file changed before it was verified and was removed",
  "not-regular": "Stored content must be a regular file",
  "store-in-use": "Content store root is already open",
  "store-full": "Content store root has no room for the blob after collecting unreferenced blobs",
};

/** A refused content operation. The message names the failure; it never echoes a value. */
export class ContentStoreRefusal extends Error {
  readonly code: ContentRefusalCode;

  constructor(code: ContentRefusalCode) {
    super(REFUSALS[code]);
    this.name = "ContentStoreRefusal";
    this.code = code;
  }
}

export const DIGEST = /^[0-9a-f]{64}$/u;

const HASH_CHUNK_BYTES = 1024 * 1024;

/** Hashes in pieces between which the event loop is yielded; the caller must not change `data`. */
export async function sha256Hex(data: Uint8Array): Promise<string> {
  const hash = createHash("sha256");
  const pacer = new WorkPacer(() => undefined);
  for (let offset = 0; offset < data.length; offset += HASH_CHUNK_BYTES) {
    const chunk = data.subarray(offset, offset + HASH_CHUNK_BYTES);
    hash.update(chunk);
    await pacer.spend(chunk.length);
  }
  return hash.digest("hex");
}

export function checkBlob(blob: ContentBlob): void {
  if (typeof blob.sha256 !== "string" || !DIGEST.test(blob.sha256)) {
    throw new ContentStoreRefusal("invalid-digest");
  }
  if (!Number.isSafeInteger(blob.size) || blob.size < 0) {
    throw new ContentStoreRefusal("size-mismatch");
  }
}

export function uniqueBlobs(blobs: readonly ContentBlob[]): ContentBlob[] {
  const unique = new KeyedMap<string, ContentBlob>();
  for (const blob of blobs) {
    checkBlob(blob);
    unique.set(`${blob.sha256}:${String(blob.size)}`, { sha256: blob.sha256, size: blob.size });
  }
  return [...unique.values()];
}
