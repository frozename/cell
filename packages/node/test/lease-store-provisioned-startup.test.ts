import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { chmod, mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createNodeService, type NodeService } from "../src/index.js";
import { LeaseStore } from "../src/lease-store.js";
import { configure } from "./node-service-fixture.js";

const DATABASE_FILE = "leases.sqlite";
const MARKER_FILE = `${DATABASE_FILE}.provisioned`;
const CRASHED_LEASE = "crashed-lease";

interface Restriction {
  readonly name: string;
  readonly legacy: boolean;
  // Whether the refusal happens after a writable open, whose close may checkpoint the WAL.
  readonly opensWritable: boolean;
  readonly apply: (dir: string, path: string) => Promise<void>;
  readonly restore: (dir: string, path: string) => Promise<void>;
}

const restrictions: readonly Restriction[] = [
  {
    name: "a database file with no permissions",
    legacy: false,
    opensWritable: false,
    apply: (_dir, path) => chmod(path, 0o000),
    restore: (_dir, path) => chmod(path, 0o600),
  },
  {
    name: "a directory with no permissions",
    legacy: false,
    opensWritable: false,
    apply: (dir) => chmod(dir, 0o000),
    restore: (dir) => chmod(dir, 0o700),
  },
  {
    name: "a read-only database file",
    legacy: false,
    opensWritable: false,
    apply: (_dir, path) => chmod(path, 0o444),
    restore: (_dir, path) => chmod(path, 0o600),
  },
  {
    name: "a read-only directory holding a legacy database",
    legacy: true,
    opensWritable: true,
    apply: (dir) => chmod(dir, 0o555),
    restore: (dir) => chmod(dir, 0o700),
  },
];

// A child process dies holding a committed lease in an uncheckpointed WAL: the state a restart
// after a crash finds, and one that only a writable connection can checkpoint.
async function crashWithLease(path: string): Promise<void> {
  const child = Bun.spawn(
    [Bun.argv[0] ?? "bun", join(import.meta.dir, "lease-store-crash-child.ts"), path],
    { stdin: "pipe", stdout: "pipe", stderr: "inherit" },
  );
  try {
    const { value } = await child.stdout.getReader().read();
    expect(value).toEqual(Uint8Array.of(1));
  } finally {
    child.kill("SIGKILL");
    await child.exited;
  }
  expect(child.signalCode).toBe("SIGKILL");
}

async function start(path: string): Promise<{ failure: unknown; started: boolean }> {
  let service: NodeService | undefined;
  try {
    service = await createNodeService(configure(path).deps);
    return { failure: undefined, started: true };
  } catch (failure) {
    return { failure, started: false };
  } finally {
    await service?.close();
  }
}

function leaseState(path: string): string | undefined {
  const store = new LeaseStore(path, (): number => 100);
  try {
    return store.lookupLease(CRASHED_LEASE)?.state;
  } finally {
    store.close();
  }
}

function persistedLeaseState(path: string): string | undefined {
  using reader = new Database(path, { readonly: true, strict: true });
  const query = reader.query<{ state: string }, [string]>("SELECT state FROM leases WHERE id = ?");
  try {
    return query.get(CRASHED_LEASE)?.state;
  } finally {
    query.finalize();
  }
}

async function walBytes(path: string): Promise<Buffer> {
  return (await readdir(join(path, ".."))).includes(`${DATABASE_FILE}-wal`)
    ? await readFile(`${path}-wal`)
    : Buffer.alloc(0);
}

// Kills: serving, or publishing a node service, over an existing lease database that cannot be
// provisioned durably; echoing the database path in the refusal; losing the uncheckpointed lease
// while closing a partially opened writable handle; leaking that handle, which blocks the clean
// close after recovery; touching the database or WAL when the refusal happens before a writable
// open; or failing to start once the permissions are restored.
test.each(restrictions)(
  "node startup over $name fails path-free, keeps the lease and starts once restored",
  async ({ legacy, opensWritable, apply, restore }): Promise<void> => {
    const dir = await mkdtemp(join(tmpdir(), "cell-lease-startup-"));
    const path = join(dir, DATABASE_FILE);
    try {
      await crashWithLease(path);
      if (legacy) await rm(join(dir, MARKER_FILE));
      const databaseBefore = await readFile(path);
      const walBefore = await walBytes(path);
      expect(walBefore.length).toBeGreaterThan(32);
      await apply(dir, path);

      const denied = await start(path);
      await restore(dir, path);

      expect(denied.started).toBe(false);
      expect(denied.failure).toBeInstanceOf(Error);
      const message = denied.failure instanceof Error ? denied.failure.message : "";
      expect(message).not.toBe("");
      expect(message).not.toContain(dir);
      expect(message).not.toContain(DATABASE_FILE);
      if (!opensWritable) {
        expect(await readFile(path)).toEqual(databaseBefore);
        expect(await walBytes(path)).toEqual(walBefore);
      }
      expect(persistedLeaseState(path)).toBe("active");

      expect(await start(path)).toEqual({ failure: undefined, started: true });
      expect((await walBytes(path)).length).toBe(0);
      expect(await readFile(join(dir, MARKER_FILE), "utf8")).toContain("provisioned");
      // The successful start reconciles the crashed lease against the (empty) backend, so the row
      // survives in a terminal state rather than active.
      expect(leaseState(path)).toBeDefined();
      expect((await readdir(dir)).filter((name) => name.startsWith("."))).toEqual([]);
    } finally {
      await chmod(dir, 0o700);
      await rm(dir, { recursive: true, force: true });
    }
  },
);
