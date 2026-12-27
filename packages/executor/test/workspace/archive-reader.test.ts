import {
  SyncLeaseInvalid,
  SyncQuota,
  SyncReject,
  TarArchiveReader,
  WorkspaceSync,
} from "@cell/executor";
import { expect, spyOn, test } from "bun:test";
import { createHash } from "node:crypto";

const goldenPath = `dir/entry-${"0".repeat(100)}`;

async function* chunks(bytes: Uint8Array, size = 77): AsyncGenerator<Uint8Array> {
  for (let index = 0; index < bytes.length; index += size)
    yield await Promise.resolve(bytes.slice(index, index + size));
}

async function golden(): Promise<Uint8Array> {
  // Checked in from tar --format=pax so writer metadata is the same on every runner.
  const file = Bun.file(new URL("./fixtures/workspace-pax.tar", import.meta.url));
  return new Uint8Array(await file.arrayBuffer());
}

// Kills: skipping PAX overrides, corrupting streamed file bytes, or resolving symlink targets.
test("reads a PAX archive across chunk boundaries", async () => {
  const bytes = await golden();
  const archive = await new TarArchiveReader(chunks(bytes)).read();
  expect(archive.bytes).toBe(bytes.length);
  expect(archive.entries.map(({ path, type }) => [path, type])).toEqual([
    ["dir", "directory"],
    [goldenPath, "file"],
    ["link", "symlink"],
  ]);
  expect(new TextDecoder().decode(archive.entries[1]?.data)).toBe("content");
  expect(archive.entries[2]?.link).toBe(goldenPath);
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
  const outcome = await Promise.race([
    result.catch((error: unknown) => error),
    Bun.sleep(100).then(() => "still waiting"),
  ]);
  expect(outcome).toBeInstanceOf(SyncLeaseInvalid);
});

// Kills: misclassifying size quotas, leaking unexpected errors, or hanging on mutated archive bytes.
test("handles ten thousand deterministic archive mutations", async () => {
  const bytes = paxArchive(
    [paxRecord("mtime", "1.2345")],
    tarHeader("file", "0", 1),
    padded(Uint8Array.of(97)),
  );
  let seed = 0x12345678;
  let accepted = 0;
  let rejected = 0;
  let overQuota = 0;
  for (let index = 0; index < 10000; index += 1) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    const mutated = bytes.slice();
    const position = seed % mutated.length;
    const block = position - (position % 512);
    mutated[position] = (mutated[position] ?? 0) ^ (1 << (seed >>> 29));
    if (index % 2 === 0 && (block === 0 || block === 1024)) {
      checksum(mutated.subarray(block, block + 512));
    }
    try {
      await new TarArchiveReader(chunks(mutated, mutated.length)).read();
      accepted += 1;
    } catch (error) {
      if (error instanceof SyncQuota) {
        overQuota += 1;
      } else {
        expect(error).toBeInstanceOf(SyncReject);
        rejected += 1;
      }
    }
  }
  expect(accepted + rejected + overQuota).toBe(10000);
  expect(accepted).toBeGreaterThan(0);
  expect(rejected).toBeGreaterThan(0);
  expect(overQuota).toBe(2);
}, 10000);

function checksum(block: Uint8Array): void {
  block.fill(32, 148, 156);
  const sum = block.reduce((total, byte) => total + byte, 0);
  block.set(new TextEncoder().encode(sum.toString(8).padStart(7, "0") + "\0"), 148);
}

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
  put(156, type);
  put(257, "ustar\0");
  put(263, "00");
  checksum(block);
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
  return await readOutcome(chunks(bytes, bytes.length));
}

async function readOutcome(
  source: AsyncIterable<Uint8Array>,
  signal?: AbortSignal,
): Promise<unknown> {
  return await new TarArchiveReader(source).read(signal).catch((error: unknown) => error);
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
  ];
  for (const value of cases) expect(await rejection(value)).toBeInstanceOf(SyncReject);
  for (const header of [tarHeader("extended", "x", 1048577), tarHeader("large", "0", 536870913)]) {
    expect(await rejection(archive(header))).toBeInstanceOf(SyncQuota);
  }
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

// Kills: producing non-plain data or changing the file bytes, link target, or fractional mtime.
test("applies a real tar through WorkspaceSync", async () => {
  const bytes = await golden();
  const installed: { path: string; link: string | undefined }[] = [];
  const sync = new WorkspaceSync(
    () => 0,
    () => "plan",
    {
      removeEntries: (): Promise<void> => Promise.resolve(),
      installEntries: (entries): Promise<void> => {
        installed.push(...entries.map(({ path, link }) => ({ path, link })));
        return Promise.resolve();
      },
    },
    () => Promise.resolve({ commit: () => true }),
  );
  const lease = (): { state: "active"; expiresAt: number } => ({
    state: "active" as const,
    expiresAt: 100,
  });
  const plan = await sync.plan("lease", lease, [
    { path: "dir", type: "directory", size: 0, mtime: 946684800000, mode: 0o755 },
    {
      path: goldenPath,
      type: "file",
      size: 7,
      mtime: 946684800123,
      mode: 0o644,
      sha256: createHash("sha256").update("content").digest("hex"),
    },
    { path: "link", type: "symlink", size: 0, mtime: 946684800000, mode: 0o700, link: goldenPath },
  ]);
  const result = await sync.apply(
    "lease",
    lease,
    new AbortController().signal,
    plan.planId,
    bytes.length,
    new TarArchiveReader(chunks(bytes)),
  );
  expect(result).toEqual({ applied: 3, bytes: bytes.length });
  expect(installed).toEqual([
    { path: "dir", link: undefined },
    { path: goldenPath, link: undefined },
    { path: "link", link: goldenPath },
  ]);
  expect(sync.isReady()).toBe(true);
});

function paxRecord(key: string, value: string): Uint8Array {
  const body = ` ${key}=${value}\n`;
  let length = new TextEncoder().encode(body).length + 1;
  while (String(length).length + new TextEncoder().encode(body).length !== length) length += 1;
  return new TextEncoder().encode(`${String(length)}${body}`);
}

function padded(bytes: Uint8Array): Uint8Array {
  const data = new Uint8Array(Math.ceil(bytes.length / 512) * 512);
  data.set(bytes);
  return data;
}

function paxArchive(
  records: Uint8Array[],
  header = tarHeader("entry"),
  body: Uint8Array = new Uint8Array(),
): Uint8Array {
  const size = records.reduce((total, record) => total + record.length, 0);
  const data = new Uint8Array(Math.ceil(size / 512) * 512);
  let offset = 0;
  for (const record of records) {
    data.set(record, offset);
    offset += record.length;
  }
  return archive(tarHeader("pax", "x", size), data, header, body);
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
  checksum(header);
  const trailing = new Uint8Array(1536);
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
  const bytes = archive(
    tarHeader("global", "g", globalRecord.length),
    padded(globalRecord),
    tarHeader("local", "x", localRecord.length),
    padded(localRecord),
    tarHeader("first"),
    tarHeader("global", "g", localRecord.length),
    padded(localRecord),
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

// Kills: allowing a source failure to escape as an unrelated error.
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

const headerCases: [string, number, number][] = [
  ["nonzero text after NUL", 5, 65],
  ["non-octal mode", 100, 56],
  ["invalid ustar magic", 257, 88],
  ["invalid ustar version", 263, 88],
];

// Kills: dropping field padding, octal, magic, or version validation independently.
test.each(headerCases)(
  "rejects a header with %s and a valid checksum",
  async (_label, offset, byte) => {
    const block = tarHeader("file");
    block[offset] = byte;
    checksum(block);
    expect(await rejection(archive(block))).toBeInstanceOf(SyncReject);
  },
);

const paxCases: [string, Uint8Array][] = [
  ["no record separator", new TextEncoder().encode("88")],
  ["unrepresentable length", new TextEncoder().encode("9007199254740993 path=x\n")],
  ["length before record value", new TextEncoder().encode("3 \n")],
  ["missing newline", new TextEncoder().encode("8 uid=1x")],
  ["no key", new TextEncoder().encode("7 =abc\n")],
  ["overlong seconds", paxRecord("mtime", "0".repeat(33))],
  ["unsafe path override", paxRecord("path", "dir/../outside")],
];

// Kills: omitting PAX framing, timestamp bounds, or path checks on overrides.
test.each(paxCases)("rejects PAX metadata with %s", async (_label, record) => {
  expect(await rejection(paxArchive([record]))).toBeInstanceOf(SyncReject);
});

// Kills: stripping a UTF-8 BOM from a filename and aliasing distinct workspace paths.
test("preserves a leading BOM as literal filename data", async () => {
  const raw = tarHeader("\uFEFFfile");
  const result = new TarArchiveReader(chunks(archive(raw, tarHeader("file")))).read();
  const paths = await result.then(
    ({ entries }) => entries.map(({ path }) => path),
    (error: unknown) => error,
  );
  expect(paths).toEqual(["\uFEFFfile", "file"]);
});

// Kills: ignoring ustar prefixes, the NUL file type, or nonempty PAX overrides.
test("decodes ustar prefixes and PAX path, size, and link overrides", async () => {
  const name = "n".repeat(100);
  const ustar = tarHeader(name, "\0");
  ustar.set(new TextEncoder().encode("dir"), 345);
  checksum(ustar);
  const records = [paxRecord("path", "renamed"), paxRecord("size", "2")];
  const file = paxArchive(records, tarHeader("original"), padded(Uint8Array.of(10, 20)));
  const target = "dir/" + name;
  const link = paxArchive([paxRecord("linkpath", target)], tarHeader("link", "2"));
  const rawLink = tarHeader("raw-link", "2");
  const rawTarget = "./dir/item";
  rawLink.set(new TextEncoder().encode(rawTarget), 157);
  checksum(rawLink);
  const bytes = archive(ustar, file.subarray(0, -1024), link.subarray(0, -1024), rawLink);
  const { entries } = await new TarArchiveReader(chunks(bytes)).read();
  expect(entries.map(({ path, type }) => [path, type])).toEqual([
    [target, "file"],
    ["renamed", "file"],
    ["link", "symlink"],
    ["raw-link", "symlink"],
  ]);
  expect(entries[1]?.data).toStrictEqual(Uint8Array.of(10, 20));
  expect(entries[1]?.data.buffer.byteLength).toBe(2);
  expect(entries[2]?.link).toBe(target);
  expect(entries[3]?.link).toBe(rawTarget);
});

// Kills: accepting a nonzero second terminator or a partial trailing padding block.
test("requires two complete zero blocks and block-aligned padding", async () => {
  const badSecond = archive(tarHeader("file"));
  badSecond[1024] = 1;
  expect(await rejection(badSecond)).toBeInstanceOf(SyncReject);
  expect(await rejection(new Uint8Array(1025))).toBeInstanceOf(SyncReject);
});

// Kills: treating permitted zero padding after both end blocks as an extra entry.
test("accepts an empty tar with zero padding", async () => {
  const bytes = new Uint8Array(1536);
  expect(await new TarArchiveReader(chunks(bytes)).read()).toEqual({
    bytes: bytes.length,
    entries: [],
  });
});

function sourceFrom(
  values: readonly Uint8Array[],
  onPull = (): void => undefined,
): AsyncIterable<Uint8Array> {
  return {
    [Symbol.asyncIterator](): AsyncIterator<Uint8Array> {
      let index = 0;
      return {
        next(): Promise<IteratorResult<Uint8Array, undefined>> {
          onPull();
          const value = values[index];
          index += 1;
          return Promise.resolve(
            value === undefined ? { done: true, value } : { done: false, value },
          );
        },
      };
    },
  };
}

// Kills: accepting non-byte input chunks even when their stream would otherwise be a valid empty tar.
test("rejects a non-byte stream chunk", async () => {
  const source = sourceFrom(["" as unknown as Uint8Array, new Uint8Array(1024)]);
  expect(await readOutcome(source)).toBeInstanceOf(SyncReject);
});

// Kills: starting to read from a source whose signal is already aborted.
test("rejects a pre-aborted archive without pulling a chunk", async () => {
  let pulls = 0;
  const source = sourceFrom([new Uint8Array(1024)], () => {
    pulls += 1;
  });
  expect(await readOutcome(source, AbortSignal.abort())).toBeInstanceOf(SyncLeaseInvalid);
  expect(pulls).toBe(0);
});

const oversized: [string, Uint8Array][] = [
  ["PAX metadata", tarHeader("pax", "x", 1048577)],
  ["one expanded file", tarHeader("first", "0", 536870913)],
  [
    "cumulative expanded files",
    archive(
      tarHeader("first", "0", 1),
      padded(Uint8Array.of(97)),
      tarHeader("next", "0", 536870912),
    ).subarray(0, -1024),
  ],
];

// Kills: omitting a declared-size bound and relying on the body reader to reject truncation.
test.each(oversized)("rejects oversized %s before pulling the body", async (_label, first) => {
  let pulls = 0;
  const source = sourceFrom([first], () => {
    pulls += 1;
  });
  expect(await readOutcome(source)).toBeInstanceOf(SyncQuota);
  expect(pulls).toBe(1);
});

// Kills: accepting a padded empty archive whose raw wire length exceeds 512 MiB.
test("caps raw wire bytes before consuming an oversized chunk", async () => {
  // A zeroed backing buffer keeps this fixture independent of file bodies and parser expansion.
  const bytes = new Uint8Array(536870912 + 512);
  expect(await readOutcome(sourceFrom([bytes]))).toBeInstanceOf(SyncQuota);
});

// Kills: staging an entry body in smaller buffers before making a second contiguous copy.
test("reads the payload directly into a single buffer", async () => {
  const payload = new Uint8Array(65537).fill(97);
  const bytes = archive(tarHeader("file", "0", payload.length), padded(payload));
  const set = spyOn(Uint8Array.prototype, "set");
  try {
    const { entries } = await new TarArchiveReader(sourceFrom([bytes])).read();
    expect(set.mock.calls.map(([source]) => source.length)).toEqual([
      512,
      payload.length,
      511,
      512,
      512,
    ]);
    expect(entries[0]?.data).toStrictEqual(payload);
  } finally {
    set.mockRestore();
  }
});

async function* directoryHeaders(count: number): AsyncGenerator<Uint8Array> {
  // Headers differ only in name and checksum. Building each one with tarHeader costs about as
  // much as a third of parsing it.
  const encoder = new TextEncoder();
  const template = tarHeader("", "5");
  const unnamedSum = Number.parseInt(new TextDecoder().decode(template.subarray(148, 155)), 8);
  for (let index = 0; index < count; index += 1) {
    const header = template.slice();
    const name = encoder.encode(String(index));
    const sum = name.reduce((total, byte) => total + byte, unnamedSum);
    header.set(name);
    header.set(encoder.encode(sum.toString(8).padStart(7, "0")), 148);
    yield await Promise.resolve(header);
  }
  yield new Uint8Array(1024);
}

// Kills: removing the buffered entry-count quota or rejecting at the exact quota.
test("bounds the number of buffered archive entries", async () => {
  const limit = 100_000;
  const { entries } = await new TarArchiveReader(directoryHeaders(limit)).read();
  expect(entries).toHaveLength(limit);
  const outcome = await readOutcome(directoryHeaders(limit + 1));
  expect(outcome instanceof SyncQuota).toBe(true);
  // Crossing the production quota takes two parses of 100,000 headers, and no smaller input
  // reaches it. That measured 2 to 3 s idle and up to 5 s with eight busy processes on ten cores.
}, 30_000);

// Kills: rejecting inert standard or vendor metadata or using it to reinterpret entry fields.
test("accepts inert PAX metadata without carrying it into archive entries", async () => {
  const rawXattr = paxRecord("SCHILY.xattr.user.sample", "xx");
  rawXattr.set([255, 0], rawXattr.length - 3);
  const records = [
    paxRecord("comment", "text"),
    paxRecord("charset", "ISO-8859-1"),
    paxRecord("hdrcharset", "BINARY"),
    paxRecord("LIBARCHIVE.creationtime", "42"),
    paxRecord("LIBARCHIVE.xattr.user.sample", "YQ=="),
    paxRecord("SCHILY.fflags", "archived"),
    rawXattr,
  ];
  const bytes = paxArchive(records, tarHeader("é"));
  const { entries } = await new TarArchiveReader(chunks(archive(tarHeader("é")))).read();
  expect(await readOutcome(chunks(bytes))).toEqual({ bytes: bytes.length, entries });
});

// Kills: accepting all vendor extensions or bypassing duplicate checks on ignored keys.
test("keeps vendor representation changes and duplicate metadata invalid", async () => {
  for (const key of [
    "SCHILY.realsize",
    "SCHILY.filetype",
    "SCHILY.mode",
    "SCHILY.mtime",
    "SCHILY.path",
    "LIBARCHIVE.linkpath",
    "LIBARCHIVE.symlinktype",
  ]) {
    expect(await rejection(paxArchive([paxRecord(key, "1")]))).toBeInstanceOf(SyncReject);
  }
  expect(
    await rejection(paxArchive([paxRecord("comment", "one"), paxRecord("comment", "two")])),
  ).toBeInstanceOf(SyncReject);
});

// Kills: accepting empty chunks as progress or skipping iterator cleanup after malformed input.
test("rejects an empty chunk without pulling again and calls return once", async () => {
  let pulls = 0;
  let returns = 0;
  const source: AsyncIterable<Uint8Array> = {
    [Symbol.asyncIterator]() {
      return {
        next(): Promise<IteratorResult<Uint8Array>> {
          pulls += 1;
          if (pulls === 3) return Promise.resolve({ done: true, value: undefined });
          return Promise.resolve({ done: false, value: new Uint8Array(pulls === 1 ? 0 : 1024) });
        },
        return(): Promise<IteratorResult<Uint8Array>> {
          returns += 1;
          throw new Error("cleanup failed");
        },
      };
    },
  };
  expect(await readOutcome(source)).toBeInstanceOf(SyncReject);
  expect(pulls).toBe(1);
  expect(returns).toBe(1);
});

// Kills: skipping return on success, replacing success with a cleanup failure, or reusing a reader.
test("calls return once even after EOF and cannot be reused", async () => {
  let iterators = 0;
  let returns = 0;
  const source: AsyncIterable<Uint8Array> = {
    [Symbol.asyncIterator]() {
      iterators += 1;
      const input = sourceFrom([new Uint8Array(1024)])[Symbol.asyncIterator]();
      return {
        next: (): Promise<IteratorResult<Uint8Array>> => input.next(),
        return(): Promise<IteratorResult<Uint8Array>> {
          returns += 1;
          return Promise.reject(new Error("cleanup failed"));
        },
      };
    },
  };
  const reader = new TarArchiveReader(source);
  expect(await reader.read()).toEqual({ bytes: 1024, entries: [] });
  expect(await reader.read().catch((error: unknown) => error)).toBeInstanceOf(SyncReject);
  expect([iterators, returns]).toEqual([1, 1]);
});

// Kills: waiting for iterator cleanup on abort, losing the abort classification, or omitting return.
test("notifies a stalled iterator without waiting for its return", async () => {
  const controller = new AbortController();
  let returns = 0;
  const source: AsyncIterable<Uint8Array> = {
    [Symbol.asyncIterator]() {
      return {
        next: () => new Promise(() => undefined),
        return(): Promise<IteratorResult<Uint8Array>> {
          returns += 1;
          return new Promise(() => undefined);
        },
      };
    },
  };
  const outcome = readOutcome(source, controller.signal);
  controller.abort();
  expect(await Promise.race([outcome, Bun.sleep(100).then(() => "still waiting")])).toBeInstanceOf(
    SyncLeaseInvalid,
  );
  expect(returns).toBe(1);
});
