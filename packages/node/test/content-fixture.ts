import type { SandboxKind } from "@cell/contract";

import { type ContentBlob, deriveContentNamespace } from "@cell/executor";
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

export type ArchivedEntry = {
  readonly path: string;
  readonly mode?: number;
  readonly mtime?: number;
} & ({ readonly text: string } | { readonly link: string } | { readonly type: "directory" });

/** An archive of files of at most one block each, links and directories. */
export function archiveOf(...entries: readonly ArchivedEntry[]): Uint8Array {
  const octal = (value: number, width: number): Uint8Array =>
    bytes(`${value.toString(8).padStart(width, "0")}\0`);
  const blocks = entries.flatMap((entry) => {
    const header = new Uint8Array(512);
    const data = bytes("text" in entry ? entry.text : "");
    header.set(bytes(entry.path), 0);
    header.set(octal(entry.mode ?? 0o644, 7), 100);
    header.set(octal(data.length, 11), 124);
    header.set(octal(entry.mtime ?? 0, 11), 136);
    header.fill(32, 148, 156);
    header.set(bytes("text" in entry ? "0" : "link" in entry ? "2" : "5"), 156);
    if ("link" in entry) header.set(bytes(entry.link), 157);
    header.set(bytes("ustar\0" + "00"), 257);
    const checksum = header.reduce((sum, byte) => sum + byte, 0);
    header.set(bytes(checksum.toString(8).padStart(6, "0") + "\0 "), 148);
    if (data.length === 0) return [header];
    const block = new Uint8Array(512);
    block.set(data);
    return [header, block];
  });
  return Uint8Array.from(Buffer.concat([...blocks, new Uint8Array(1024)]));
}

export interface ContentFixtureOptions {
  readonly maxBytes?: number;
  readonly reflink?: boolean;
}

export interface ContentFixture {
  readonly root: string;
  readonly options: ContentFixtureOptions;
  /** The file steps the store was last opened with. */
  files: Partial<ContentFiles>;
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
  options: ContentFixtureOptions = {},
): Promise<ContentFixture> {
  const root = mkdtempSync(join(tmpdir(), "cell-content-"));
  const fixture: ContentFixture = {
    root,
    options,
    files,
    store: await ClientContentStore.open({ ...options, root }, files),
    async reopen(replacement: Partial<ContentFiles> = {}): Promise<ClientContentStore> {
      fixture.store.close();
      fixture.files = replacement;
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
    async [Symbol.asyncDispose](): Promise<void> {
      try {
        if (!(await unlinkPassEnds(fixture.store))) {
          throw new Error("a deferred unlink pass outlived its test");
        }
      } finally {
        try {
          fixture.store.close();
        } finally {
          rmSync(root, { recursive: true, force: true });
        }
      }
    },
  };
  return fixture;
}

/**
 * Index `count` blobs of `size` bytes for the client straight into the database, then reopen the
 * store, with the file steps it had, so that it counts them. No file is written: removing a
 * missing file succeeds.
 */
export async function seedIndex(
  f: ContentFixture,
  count: number,
  size: number,
  client = "client-a",
  kind: SandboxKind = "check",
): Promise<ContentBlob[]> {
  f.store.close();
  const namespace = deriveContentNamespace(client, kind);
  const seeded: ContentBlob[] = [];
  {
    using db = new Database(join(f.root, "content.sqlite"));
    const from =
      db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM content_blobs").get()?.n ?? 0;
    const insert = db.query(
      "INSERT INTO content_blobs (namespace, sha256, size, file) VALUES (?, ?, ?, ?)",
    );
    db.transaction(() => {
      for (let n = from; n < from + count; n += 1) {
        const sha256 = n.toString(16).padStart(64, "0");
        insert.run(namespace, sha256, size, `${sha256}.seed`);
        seeded.push({ sha256, size });
      }
    })();
  }
  f.store = await ClientContentStore.open({ ...f.options, root: f.root }, f.files);
  return seeded;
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

/**
 * Waits for the store's deferred unlink pass, if one is running, to finish, stop for a busy window
 * or fail. An empty content_unlinks table is not enough: the pass reads the index once more after
 * its last file, and a store closed before that read logs the pass's failure into a later test.
 * The store exposes no such state, so this reads its private flag and refuses a renamed one.
 */
export async function unlinkPassEnds(store: ClientContentStore): Promise<boolean> {
  return await settles(() => {
    const running: unknown = Reflect.get(store, "finishing");
    if (typeof running !== "boolean") throw new Error("the store has no finishing flag");
    return !running;
  });
}
