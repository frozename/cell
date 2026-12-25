import type { ContentBlob } from "@cell/executor";

import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { ContentFiles } from "../src/content-files.js";

import { ClientContentStore } from "../src/content-store.js";

const encoder = new TextEncoder();

export function bytes(text: string): Uint8Array {
  return encoder.encode(text);
}

export function blob(text: string): ContentBlob & { data: Uint8Array } {
  const data = bytes(text);
  return { sha256: createHash("sha256").update(data).digest("hex"), size: data.length, data };
}

export interface ContentFixture {
  readonly root: string;
  store: ClientContentStore;
  /** Close and reopen the store on the same root, as a restart after a crash would. */
  reopen(files?: Partial<ContentFiles>): Promise<ClientContentStore>;
  /** Every blob file on disk, across all namespaces. */
  blobFiles(): string[];
  table(name: "content_blobs" | "content_refs" | "content_unlinks"): Record<string, unknown>[];
  [Symbol.asyncDispose](): Promise<void>;
}

export async function contentFixture(
  files: Partial<ContentFiles> = {},
  options: { readonly maxBytes?: number } = {},
): Promise<ContentFixture> {
  const root = mkdtempSync(join(tmpdir(), "cell-content-"));
  const fixture: ContentFixture = {
    root,
    store: await ClientContentStore.open({ ...options, root }, files),
    async reopen(replacement: Partial<ContentFiles> = {}): Promise<ClientContentStore> {
      fixture.store.close();
      fixture.store = await ClientContentStore.open({ ...options, root }, replacement);
      return fixture.store;
    },
    blobFiles(): string[] {
      const blobs = join(root, "blobs");
      return readdirSync(blobs).flatMap((namespace) =>
        readdirSync(join(blobs, namespace)).map((name) => `${namespace}/${name}`),
      );
    },
    table(name): Record<string, unknown>[] {
      using db = new Database(join(root, "content.sqlite"), { readonly: true });
      return db.query(`SELECT * FROM ${name}`).all() as Record<string, unknown>[];
    },
    [Symbol.asyncDispose](): Promise<void> {
      try {
        fixture.store.close();
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
      return Promise.resolve();
    },
  };
  return fixture;
}

export async function refusal(operation: Promise<unknown>): Promise<unknown> {
  try {
    await operation;
  } catch (error) {
    return error;
  }
  return undefined;
}

/** Polls until the check holds. The deadline is many times what a working store needs. */
export async function settles(check: () => boolean): Promise<boolean> {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    if (check()) return true;
    await Bun.sleep(5);
  }
  return check();
}
