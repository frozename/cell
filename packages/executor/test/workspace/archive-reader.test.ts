import { SyncReject, TarArchiveReader, WorkspaceSync } from "@cell/executor";
import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

async function* chunks(bytes: Uint8Array, size = 77): AsyncGenerator<Uint8Array> {
  for (let index = 0; index < bytes.length; index += size)
    yield await Promise.resolve(bytes.slice(index, index + size));
}

async function golden(): Promise<Uint8Array> {
  const dir = await mkdtemp(join(tmpdir(), "cell-tar-"));
  try {
    await writeFile(join(dir, "file"), "content");
    await symlink("file", join(dir, "link"));
    const child = Bun.spawn(["tar", "--format=pax", "-cf", "-", "file", "link"], {
      cwd: dir,
      stdout: "pipe",
      stderr: "pipe",
    });
    const bytes = new Uint8Array(await new Response(child.stdout).arrayBuffer());
    if ((await child.exited) !== 0) throw new Error("tar failed");
    return bytes;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

// Kills: skipping PAX overrides, corrupting streamed file bytes, or resolving symlink targets.
test("reads a PAX archive across chunk boundaries", async () => {
  const bytes = await golden();
  const archive = await new TarArchiveReader(chunks(bytes)).read();
  expect(archive.bytes).toBe(bytes.length);
  expect(archive.entries.map(({ path, type }) => [path, type])).toEqual([
    ["file", "file"],
    ["link", "symlink"],
  ]);
  expect(new TextDecoder().decode(archive.entries[0]?.data)).toBe("content");
  expect(archive.entries[1]?.link).toBe("file");
});

// Kills: accepting a corrupted checksum or a truncated archive.
test("rejects malformed and truncated archives", async () => {
  const bytes = await golden();
  const damaged = bytes.slice();
  damaged[0] = (damaged[0] ?? 0) ^ 1;
  expect(
    await new TarArchiveReader(chunks(damaged)).read().catch((error: unknown) => error),
  ).toBeInstanceOf(SyncReject);
  expect(
    await new TarArchiveReader(chunks(bytes.slice(0, 513))).read().catch((error: unknown) => error),
  ).toBeInstanceOf(SyncReject);
});

// Kills: ignoring cancellation while waiting for the next input chunk.
test("aborts a stalled stream", async () => {
  const controller = new AbortController();
  const source: AsyncIterable<Uint8Array> = {
    [Symbol.asyncIterator]() {
      return { next: () => new Promise(() => undefined) };
    },
  };
  const result = new TarArchiveReader(source).read(controller.signal);
  controller.abort();
  expect(await result.catch((error: unknown) => error)).toBeInstanceOf(SyncReject);
});

// Kills: failing to reject mutated headers without crashing the parser.
test("handles ten thousand deterministic header mutations", async () => {
  const bytes = await golden();
  let seed = 0x12345678;
  for (let index = 0; index < 10000; index += 1) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    const mutated = bytes.slice();
    const position = seed % mutated.length;
    mutated[position] = (mutated[position] ?? 0) ^ 1;
    if (index % 2 === 0 && position < 512) {
      mutated.fill(32, 148, 156);
      const sum = mutated.subarray(0, 512).reduce((total, byte) => total + byte, 0);
      mutated.set(new TextEncoder().encode(sum.toString(8).padStart(7, "0") + "\0"), 148);
    }
    try {
      await new TarArchiveReader(chunks(mutated, mutated.length)).read();
    } catch (error) {
      expect(error).toBeInstanceOf(SyncReject);
    }
  }
  expect(seed).toBeGreaterThan(0);
});

function tarHeader(name: string, type = "0", size = 0, mode = 0o644): Uint8Array {
  const block = new Uint8Array(512);
  const encoder = new TextEncoder();
  const put = (offset: number, value: string): void => {
    block.set(encoder.encode(value), offset);
  };
  const number = (offset: number, length: number, value: number): void => {
    put(offset, value.toString(8).padStart(length - 1, "0") + "\0");
  };
  put(0, name);
  number(100, 8, mode);
  number(108, 8, 0);
  number(116, 8, 0);
  number(124, 12, size);
  number(136, 12, 0);
  block.fill(32, 148, 156);
  put(156, type);
  put(257, "ustar\0");
  put(263, "00");
  number(
    148,
    8,
    block.reduce((sum, byte) => sum + byte, 0),
  );
  return block;
}

function archive(...blocks: Uint8Array[]): Uint8Array {
  const size = blocks.reduce((total, block) => total + block.length, 1024);
  const result = new Uint8Array(size);
  let offset = 0;
  for (const block of blocks) {
    result.set(block, offset);
    offset += block.length;
  }
  return result;
}

async function rejection(bytes: Uint8Array): Promise<unknown> {
  return await new TarArchiveReader(chunks(bytes, bytes.length))
    .read()
    .catch((error: unknown) => error);
}

// Kills: accepting unsafe paths, special types, duplicate names, or privilege bits with valid checksums.
test("rejects hostile valid-checksum headers", async () => {
  const cases = [
    archive(tarHeader("/absolute")),
    archive(tarHeader("a/../b")),
    archive(tarHeader("a/./b")),
    archive(tarHeader("a//b")),
    archive(tarHeader("a\\b")),
    ...["1", "3", "4", "6", "7", "S"].map((type) => archive(tarHeader("entry", type))),
    archive(tarHeader("entry", "0", 0, 0o1644)),
    archive(tarHeader("entry", "0", 0, 0o2644)),
    archive(tarHeader("entry", "0", 0, 0o4644)),
    archive(tarHeader("entry"), tarHeader("entry")),
    archive(tarHeader("entry", "5", 1), new Uint8Array(512)),
    archive(tarHeader("extended", "x", 1048577)),
    archive(tarHeader("large", "0", 536870913)),
  ];
  for (const value of cases) expect(await rejection(value)).toBeInstanceOf(SyncReject);
});

// Kills: accepting malformed PAX records, sparse metadata, or a dangling extension.
test("rejects malformed PAX extensions", async () => {
  for (const record of ["17 GNU.sparse.x=1\n", "broken", "11 path=x\n"]) {
    const payload = new TextEncoder().encode(record);
    const data = new Uint8Array(512);
    data.set(payload);
    expect(
      await rejection(archive(tarHeader("pax", "x", payload.length), data, tarHeader("entry"))),
    ).toBeInstanceOf(SyncReject);
  }
  expect(await rejection(archive(tarHeader("pax", "x")))).toBeInstanceOf(SyncReject);
});

// Kills: ignoring a valid global PAX timestamp.
test("applies global PAX records", async () => {
  const data = new Uint8Array(512);
  data.set(new TextEncoder().encode("13 mtime=1.5\n"));
  const value = archive(tarHeader("global", "g", 13), data, tarHeader("entry"));
  const result = await new TarArchiveReader(chunks(value)).read();
  expect(result.entries[0]?.mtime).toBe("1.5");
});

// Kills: producing archive entries that cannot cross the WorkspaceSync plain-data boundary.
test("applies a real tar through WorkspaceSync", async () => {
  const payload = new Uint8Array(512);
  payload[0] = 97;
  const bytes = archive(tarHeader("file", "0", 1), payload);
  const installed: string[] = [];
  const sync = new WorkspaceSync(
    () => 0,
    () => "plan",
    {
      removeEntries: (): Promise<void> => Promise.resolve(),
      installEntries: (entries): Promise<void> => {
        installed.push(...entries.map((item) => item.path));
        return Promise.resolve();
      },
    },
    () => Promise.resolve({ commit: () => true }),
  );
  const lease = (): { state: "active"; expiresAt: number } => ({
    state: "active" as const,
    expiresAt: 100,
  });
  const plan = sync.plan("lease", lease, [
    {
      path: "file",
      type: "file",
      size: 1,
      mtime: 0,
      mode: 0o644,
      sha256: createHash("sha256").update("a").digest("hex"),
    },
  ]);
  const result = await sync.apply(
    "lease",
    lease,
    new AbortController().signal,
    plan.planId,
    bytes.length,
    new TarArchiveReader(chunks(bytes)),
  );
  expect(result).toEqual({ applied: 1, bytes: bytes.length });
  expect(installed).toEqual(["file"]);
  expect(sync.isReady()).toBe(true);
});

function paxRecord(key: string, value: string): Uint8Array {
  const body = ` ${key}=${value}\n`;
  let length = new TextEncoder().encode(body).length + 1;
  while (String(length).length + new TextEncoder().encode(body).length !== length) length += 1;
  return new TextEncoder().encode(`${String(length)}${body}`);
}

function paxArchive(records: Uint8Array[], header = tarHeader("entry")): Uint8Array {
  const size = records.reduce((total, record) => total + record.length, 0);
  const data = new Uint8Array(Math.ceil(size / 512) * 512);
  let offset = 0;
  for (const record of records) {
    data.set(record, offset);
    offset += record.length;
  }
  return archive(tarHeader("pax", "x", size), data, header);
}

// Kills: bypassing PAX numeric validation or accepting duplicate and invalid metadata keys.
test("validates PAX numeric and key fields", async () => {
  const cases = [
    [paxRecord("size", "not-a-number")],
    [paxRecord("size", "9007199254740992")],
    [paxRecord("mtime", "invalid")],
    [paxRecord("mtime", "-1")],
    [paxRecord("mtime", "9007199254741")],
    [paxRecord("path", "first"), paxRecord("path", "second")],
    [paxRecord("path", "a\0b")],
    [paxRecord("GNU.sparse.map", "0,1")],
  ];
  for (const records of cases)
    expect(await rejection(paxArchive(records))).toBeInstanceOf(SyncReject);
  const value = await new TarArchiveReader(chunks(paxArchive([paxRecord("size", "0")]))).read();
  expect(value.entries[0]?.size).toBe(0);
});

// Kills: accepting invalid UTF-8, nonzero trailing data, or a missing end block.
test("validates header encoding and archive termination", async () => {
  const header = tarHeader("entry");
  header[0] = 255;
  header.fill(32, 148, 156);
  const sum = header.reduce((total, byte) => total + byte, 0);
  header.set(new TextEncoder().encode(sum.toString(8).padStart(7, "0") + "\0"), 148);
  const trailing = archive(tarHeader("entry"));
  trailing[trailing.length - 1] = 1;
  for (const value of [archive(header), trailing, new Uint8Array(512), new Uint8Array(0)]) {
    expect(await rejection(value)).toBeInstanceOf(SyncReject);
  }
});

// Kills: rejecting valid directory entries or retaining the tar directory slash in the workspace path.
test("reads directory entries", async () => {
  const bytes = archive(tarHeader("dir/", "5", 0, 0o755));
  const result = await new TarArchiveReader(chunks(bytes)).read();
  expect(result.entries).toEqual([
    {
      path: "dir",
      type: "directory",
      size: 0,
      mtime: "0",
      mode: 0o755,
      data: new Uint8Array(),
      sparse: false,
    },
  ]);
});

// Kills: retaining global PAX overrides after a local empty value or a global deletion.
test("clears global PAX attributes with empty values", async () => {
  const globalRecord = paxRecord("path", "renamed");
  const localRecord = paxRecord("path", "");
  const pad = (record: Uint8Array): Uint8Array => {
    const result = new Uint8Array(512);
    result.set(record);
    return result;
  };
  const bytes = archive(
    tarHeader("global", "g", globalRecord.length),
    pad(globalRecord),
    tarHeader("local", "x", localRecord.length),
    pad(localRecord),
    tarHeader("first"),
    tarHeader("global", "g", localRecord.length),
    pad(localRecord),
    tarHeader("second"),
  );
  const result = await new TarArchiveReader(chunks(bytes)).read();
  expect(result.entries.map((item) => item.path)).toEqual(["first", "second"]);
});

// Kills: accepting a second extension while a local PAX header is pending.
test("rejects consecutive local PAX extensions", async () => {
  const bytes = archive(tarHeader("one", "x"), tarHeader("two", "x"), tarHeader("entry"));
  expect(await rejection(bytes)).toBeInstanceOf(SyncReject);
});

// Kills: allowing an invalid stream chunk or a source failure to escape as an unrelated error.
test("maps invalid input stream failures to SyncReject", async () => {
  const bad: AsyncIterable<Uint8Array> = {
    [Symbol.asyncIterator]() {
      return { next: () => Promise.reject(new Error("source failure")) };
    },
  };
  expect(await new TarArchiveReader(bad).read().catch((error: unknown) => error)).toBeInstanceOf(
    SyncReject,
  );
});
