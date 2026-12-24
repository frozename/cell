import type { SandboxKind } from "@cell/contract";
import type { ContentBlob } from "@cell/executor";

import type { ContentFiles } from "./content-files.js";

export type ContentRefusalCode =
  | "invalid-digest"
  | "size-mismatch"
  | "digest-mismatch"
  | "not-found"
  | "corrupt"
  | "invalid-target";

const REFUSALS: Record<ContentRefusalCode, string> = {
  "invalid-digest": "Content digest must be 64 lowercase hex SHA-256 characters",
  "size-mismatch": "Content length does not match the declared size",
  "digest-mismatch": "Content bytes do not match the declared digest",
  "not-found": "Content is not available to this client",
  corrupt: "Stored content failed verification and was dropped",
  "invalid-target": "Materialization target must be a normalized absolute path",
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

/** Who holds a blob. Every holder lives as long as this process: open() releases them all. */
export interface ContentHolder {
  readonly holder: string;
  /** Groups holders so that one call releases every hold a lease took. */
  readonly scope: string;
}

export interface ContentCollection {
  readonly removed: number;
  readonly bytes: number;
}

export type Materialization = "reflink" | "copy";

/** Not yet implemented: every operation reports nothing held and stores nothing. */
export class ClientContentStore {
  static open(
    _options: { readonly root: string },
    _files: Partial<ContentFiles> = {},
  ): Promise<ClientContentStore> {
    return Promise.resolve(new ClientContentStore());
  }

  close(): void {
    return undefined;
  }

  findMissing(_client: string, _kind: SandboxKind, blobs: readonly ContentBlob[]): ContentBlob[] {
    return [...blobs];
  }

  pin(
    _client: string,
    _kind: SandboxKind,
    _blobs: readonly ContentBlob[],
    _holder: ContentHolder,
  ): Set<string> {
    return new Set();
  }

  release(_client: string, _kind: SandboxKind, _holder: string): void {
    return undefined;
  }

  releaseScope(_client: string, _kind: SandboxKind, _scope: string): void {
    return undefined;
  }

  retain(
    _client: string,
    _kind: SandboxKind,
    _blobs: readonly ContentBlob[],
    _holder: ContentHolder,
  ): void {
    return undefined;
  }

  upload(
    _client: string,
    _kind: SandboxKind,
    _blob: ContentBlob,
    _data: Uint8Array,
    _holder?: ContentHolder,
  ): Promise<"stored" | "present"> {
    return Promise.resolve("stored");
  }

  read(_client: string, _kind: SandboxKind, _sha256: string): Promise<Uint8Array> {
    return Promise.reject(new ContentStoreRefusal("not-found"));
  }

  materialize(
    _client: string,
    _kind: SandboxKind,
    _sha256: string,
    _target: string,
  ): Promise<Materialization> {
    return Promise.reject(new ContentStoreRefusal("not-found"));
  }

  collect(): Promise<ContentCollection> {
    return Promise.resolve({ removed: 0, bytes: 0 });
  }
}
