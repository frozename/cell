import { expect, test } from "bun:test";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { LeaseStore } from "../src/lease-store.js";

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
  expect((await readFile(`${path}-wal`)).length).toBeGreaterThan(32);
}

async function damageLeaseRoot(path: string): Promise<void> {
  const bytes = await readFile(path);
  const encodedSize = bytes.readUInt16BE(16);
  const pageSize = encodedSize === 1 ? 65536 : encodedSize;
  expect(bytes[pageSize]).toBe(0x05);
  bytes.fill(0xff, pageSize, pageSize + 32);
  await writeFile(path, bytes);
}

async function snapshot(dir: string): Promise<{ name: string; bytes: Buffer }[]> {
  // Even a readonly WAL reader can update or recreate SQLite's shared-memory index.
  const names = (await readdir(dir)).filter((name) => !name.endsWith("-shm")).sort();
  return await Promise.all(
    names.map(async (name) => ({ name, bytes: await readFile(join(dir, name)) })),
  );
}

// Kills: opening writable or checkpointing the crashed WAL before rejecting a damaged database.
test("a failed lease database open preserves the crash files", async () => {
  const dir = await mkdtemp(join(tmpdir(), "cell-lease-failed-open-"));
  try {
    const path = join(dir, "leases.sqlite");
    await crashWithLease(path);
    await damageLeaseRoot(path);
    const before = await snapshot(dir);

    let failure: unknown;
    try {
      new LeaseStore(
        path,
        () => 100,
        () => new Set(["crashed-lease"]),
      ).close();
    } catch (error) {
      failure = error;
    }
    expect(failure).toBeInstanceOf(Error);
    expect(failure).toMatchObject({
      code: "SQLITE_CORRUPT",
      message: "database disk image is malformed",
    });
    expect(await snapshot(dir)).toEqual(before);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// Kills: refusing an intact crashed WAL database or dropping its committed lease frames.
test("a healthy crashed lease database recovers the lease from its WAL", async () => {
  const dir = await mkdtemp(join(tmpdir(), "cell-lease-crash-recovery-"));
  try {
    const path = join(dir, "leases.sqlite");
    await crashWithLease(path);
    const store = new LeaseStore(path, () => 100);
    try {
      expect(store.lookupLease("crashed-lease")).toMatchObject({
        state: "active",
        expiresAtS: 160,
      });
    } finally {
      store.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
