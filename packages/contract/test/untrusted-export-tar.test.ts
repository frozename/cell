import { EXPORT_MAX_BYTES, prepareArchive, prepareExportArchive } from "@cell/contract";
import { readExportTar } from "@cell/contract/untrusted";
import { expect, test } from "bun:test";

import {
  chunked,
  collect,
  concat,
  encode,
  header,
  outcome,
  padded,
  pax,
  sealed,
  sha256,
  trailer,
} from "./untrusted-export-tar-fixture.js";

const longPath = `.cell-export/${"z".repeat(120)}/${"f".repeat(110)}.csv`;
const files = [
  { path: ".cell-export/a.csv", data: encode("id,value\nsample,1\n") },
  { path: ".cell-export/empty.txt", data: new Uint8Array() },
  { path: ".cell-export/padded.bin", data: new Uint8Array(513).fill(7) },
  { path: longPath, data: encode("long\n") },
];

async function exportTar(selection = files): Promise<Uint8Array> {
  return await collect(prepareExportArchive(selection).stream());
}

async function read(bytes: Uint8Array, options = {}): Promise<unknown> {
  return await readExportTar(chunked(bytes, 4096), options);
}

const one = [{ path: ".cell-export/a.csv", data: encode("abc") }];
// The one-file tar, header, data block, then trailer.
const member = (tar: Uint8Array): Uint8Array => tar.subarray(0, tar.length - 1024);

// Kills: a reader that drops, reorders, resizes or misdigests a member, or loses bytes at a chunk edge.
test("reads the export writer's output back to its paths, sizes, digests and bytes", async () => {
  const tar = await exportTar();
  const expected = await Promise.all(
    files.map(async ({ path, data }) => ({ path, size: data.length, sha256: await sha256(data) })),
  );
  for (const step of [1, 100, 511, 512, 513, tar.length]) {
    const seen = new Map<string, Uint8Array[]>();
    const members = await readExportTar(chunked(tar, step), {
      onData: (path, chunk) => {
        seen.set(path, [...(seen.get(path) ?? []), chunk.slice()]);
      },
    });
    expect({ step, members }).toEqual({ step, members: expected });
    for (const { path, data } of files)
      expect({ path, data: concat(...(seen.get(path) ?? [])) }).toEqual({ path, data });
  }
});

// Kills: refusing the two-block trailer alone, which is the export of an empty selection.
test("reads an empty selection as no members", async () => {
  expect(await readExportTar(chunked(await exportTar([]), 512))).toEqual([]);
});

// Kills: accepting a symlink, hard link or directory member because its header is well formed.
test("refuses link and directory members", async () => {
  const symlink = await collect(
    prepareArchive([
      { path: ".cell-export/a.csv", type: "symlink", mode: 0o644, mtime: 0, link: "b" },
    ]).stream(),
  );
  const directory = await collect(
    prepareArchive([{ path: ".cell-export/d", type: "directory", mode: 0o644, mtime: 0 }]).stream(),
  );
  const hardlink = concat(header({ name: ".cell-export/a.csv", type: "1", size: 0 }), trailer);
  expect({
    symlink: await outcome(read(symlink)),
    directory: await outcome(read(directory)),
    hardlink: await outcome(read(hardlink)),
  }).toEqual({ symlink: "type", directory: "type", hardlink: "type" });
});

// Kills: dropping the strictly ascending path check, which is also what refuses a duplicate.
test("refuses a duplicate or out-of-order path", async () => {
  const a = member(await exportTar(one));
  const b = member(await exportTar([{ path: ".cell-export/b.csv", data: encode("b") }]));
  expect({
    duplicate: await outcome(read(concat(a, a, trailer))),
    descending: await outcome(read(concat(b, a, trailer))),
    ascending: await outcome(read(concat(a, b, trailer))),
  }).toEqual({ duplicate: "path", descending: "path", ascending: "accepted" });
});

// Kills: an unsafe path accepted because it is not compared against the writer's grammar.
test("refuses a traversal, absolute or non-UTF-8 member path", async () => {
  const named = (name: Uint8Array): Uint8Array => {
    const block = header({ name: "x", size: 0 });
    block.fill(0, 0, 100);
    block.set(name, 0);
    return concat(sealed(block), trailer);
  };
  expect({
    traversal: await outcome(read(named(encode(".cell-export/../a")))),
    absolute: await outcome(read(named(encode("/a")))),
    invalid: await outcome(read(named(Uint8Array.from([0x61, 0xff])))),
  }).toEqual({ traversal: "path", absolute: "path", invalid: "path" });
});

// Kills: skipping the checksum, or trusting a header that differs from the one the writer emits.
test("refuses a bad checksum or any header field the export writer would not write", async () => {
  const tar = await exportTar(one);
  const checksum = tar.slice();
  checksum[150] = (checksum[150] ?? 0) ^ 1;
  const mode = tar.slice();
  mode.set(header({ name: ".cell-export/a.csv", mode: 0o755, size: 3 }), 0);
  const moved = tar.slice();
  moved.set(header({ name: "a.csv", prefix: ".cell-export", size: 3 }), 0);
  const mtime = await collect(
    prepareArchive([
      { path: ".cell-export/a.csv", type: "file", mode: 0o644, mtime: 8000, data: encode("abc") },
    ]).stream(),
  );
  expect({
    checksum: await outcome(read(checksum)),
    mode: await outcome(read(mode)),
    moved: await outcome(read(moved)),
    mtime: await outcome(read(mtime)),
  }).toEqual({ checksum: "header", mode: "header", moved: "header", mtime: "header" });
});

// Kills: treating the end of the input inside a header, member or trailer as a complete tar.
test("refuses a truncated header, member or trailer", async () => {
  const tar = await exportTar(one);
  expect({
    header: await outcome(read(tar.subarray(0, 100))),
    member: await outcome(read(tar.subarray(0, 514))),
    padding: await outcome(read(tar.subarray(0, 600))),
    trailer: await outcome(read(tar.subarray(0, tar.length - 512))),
  }).toEqual({
    header: "truncated",
    member: "truncated",
    padding: "truncated",
    trailer: "truncated",
  });
});

// Kills: stopping at the first zero block without checking that the input ends after the second.
test("refuses anything after the two trailer blocks", async () => {
  const tar = await exportTar(one);
  const halfTrailer = concat(member(tar), new Uint8Array(512), header({ name: "x", size: 0 }));
  expect({
    byte: await outcome(read(concat(tar, Uint8Array.of(0)))),
    block: await outcome(read(concat(tar, new Uint8Array(512)))),
    member: await outcome(read(concat(tar, member(tar)))),
    halfTrailer: await outcome(read(halfTrailer)),
  }).toEqual({ byte: "trailing", block: "trailing", member: "trailing", halfTrailer: "trailing" });
});

// Kills: data hidden in block padding after a member or after its PAX records.
test("refuses non-zero padding", async () => {
  const tar = await exportTar(one);
  const data = tar.slice();
  data[1023] = 1;
  const long = await exportTar([{ path: longPath, data: encode("x") }]);
  const records = long.slice();
  records[1023] = 1;
  expect({
    data: await outcome(read(data)),
    records: await outcome(read(records)),
  }).toEqual({ data: "padding", records: "padding" });
});

// Kills: a PAX size bound tightened below the 4106-byte record of the longest workspace path, which
// would refuse a path the export writer emits legally.
test("reads a member whose PAX path is the longest workspace path", async () => {
  const path = `.cell-export/${`${"d".repeat(100)}/`.repeat(40)}${"e".repeat(42)}`;
  const data = encode("deep\n");
  const members = await read(await exportTar([{ path, data }]));
  expect({ length: encode(path).length, members }).toEqual({
    length: 4095,
    members: [{ path, size: data.length, sha256: await sha256(data) }],
  });
});

// Kills: cutting a PAX path record at its first newline instead of at its decimal length, which
// refuses a long path holding a newline that the export writer emits legally.
test("reads back long and short paths that hold a newline", async () => {
  const paths = [
    `.cell-export/a\n${"b".repeat(200)}`,
    `.cell-export/${"a".repeat(200)}\nb`,
    ".cell-export/c\nd",
  ];
  const selection = paths.map((path) => ({ path, data: encode(path) }));
  const expected = await Promise.all(
    selection.map(async ({ path, data }) => ({
      path,
      size: data.length,
      sha256: await sha256(data),
    })),
  );
  expect(await read(await exportTar(selection))).toEqual(expected);
});

// Kills: a reader that spins forever on a source yielding empty chunks, or a bound so tight that
// empty chunks between real ones refuse a valid body.
test("refuses a source that yields more than 1024 empty chunks in a row", async () => {
  const tar = await exportTar(one);
  async function* stalling(empties: number): AsyncGenerator<Uint8Array> {
    for (let index = 0; index < empties; index += 1) yield await Promise.resolve(new Uint8Array());
    yield tar;
  }
  expect({
    at: await outcome(readExportTar(stalling(1024))),
    over: await outcome(readExportTar(stalling(1025))),
  }).toEqual({ at: "accepted", over: "stalled" });
});

// Kills: buffering a PAX header of any claimed size, or reading a long path past the path limit.
test("refuses an oversize PAX record before reading it", async () => {
  let pulls = 0;
  async function* huge(): AsyncGenerator<Uint8Array> {
    pulls += 1;
    yield await Promise.resolve(header({ name: "PaxHeader", type: "x", mode: 0, size: 1 << 20 }));
    pulls += 1;
    yield new Uint8Array(1 << 20);
  }
  const deep = `.cell-export/${Array.from({ length: 48 }, () => "d".repeat(100)).join("/")}`;
  const long = await exportTar([{ path: deep, data: encode("x") }]);
  expect({
    huge: await outcome(readExportTar(huge())),
    pulls,
    long: await outcome(read(long)),
  }).toEqual({ huge: "pax", pulls: 1, long: "pax" });
});

// Kills: honouring a PAX size or other record the export writer never writes, PAX on a short path,
// or parsing the octal prefix of a PAX header size field that the writer would not write.
test("refuses PAX records other than the one path record the writer emits", async () => {
  const data = padded(encode("abc"));
  const entry = header({ name: "PaxEntry", size: 3 });
  const record = (body: string): string => {
    for (let length = body.length + 2; ; length += 1)
      if (`${String(length)} ${body}`.length === length) return `${String(length)} ${body}`;
  };
  const path = record(`path=${longPath}\n`);
  const sizeConflict = concat(pax(path + record("size=9\n")), entry, data, trailer);
  const sizeOnly = concat(pax(record("size=3\n")), entry, data, trailer);
  const short = concat(pax(record("path=.cell-export/a.csv\n")), entry, data, trailer);
  const doubled = concat(pax(path), pax(path), entry, data, trailer);
  const badLength = concat(pax(`999 path=${longPath}\n`), entry, data, trailer);
  const exact = concat(pax(path), entry, data, trailer);
  const nonOctal = exact.slice();
  nonOctal.set(encode("0000000040x\0"), 124);
  nonOctal.set(sealed(nonOctal.subarray(0, 512)), 0);
  expect({
    sizeConflict: await outcome(read(sizeConflict)),
    sizeOnly: await outcome(read(sizeOnly)),
    short: await outcome(read(short)),
    doubled: await outcome(read(doubled)),
    badLength: await outcome(read(badLength)),
    nonOctal: await outcome(read(nonOctal)),
    exact: await outcome(read(exact)),
  }).toEqual({
    sizeConflict: "pax",
    sizeOnly: "pax",
    short: "pax",
    doubled: "pax",
    badLength: "pax",
    nonOctal: "header",
    exact: "accepted",
  });
});

// Kills: an off-by-one at the file-count cap, or a cap that is not applied at all.
test("refuses more members than maxFiles", async () => {
  const tar = await exportTar(files);
  expect({
    at: await outcome(read(tar, { maxFiles: files.length })),
    over: await outcome(read(tar, { maxFiles: files.length - 1 })),
  }).toEqual({ at: "accepted", over: "limit" });
});

// Kills: a byte-cap check that is off by one, leaves out the trailer, or runs only after a member's
// bytes have gone through onData, so the member that crosses maxBytes is delivered before refusal.
test("refuses a tar longer than maxBytes before reading the member that crosses it", async () => {
  const tar = await exportTar(files);
  const delivered = async (maxBytes: number): Promise<{ result: string; paths: string[] }> => {
    const paths = new Set<string>();
    const result = await outcome(
      readExportTar(chunked(tar, 4096), {
        maxBytes,
        onData: (path) => {
          paths.add(path);
        },
      }),
    );
    return { result, paths: [...paths] };
  };
  let pulls = 0;
  async function* claim(): AsyncGenerator<Uint8Array> {
    pulls += 1;
    yield await Promise.resolve(header({ name: ".cell-export/a.csv", size: EXPORT_MAX_BYTES }));
    pulls += 1;
    yield new Uint8Array(512);
  }
  // The empty member sends no bytes, so it never reaches onData.
  const before = files.filter(({ data }) => data.length > 0).map(({ path }) => path);
  expect({
    at: await delivered(tar.length),
    over: await delivered(tar.length - 1),
    claim: await outcome(readExportTar(claim())),
    pulls,
  }).toEqual({
    at: { result: "accepted", paths: before },
    over: { result: "limit", paths: before.filter((path) => path !== longPath) },
    claim: "limit",
    pulls: 1,
  });
});

// Kills: accepting the trailer of an empty selection without comparing it with maxBytes.
test("refuses an empty selection longer than maxBytes", async () => {
  const empty = await exportTar([]);
  expect({
    at: await outcome(read(empty, { maxBytes: 1024 })),
    over: await outcome(read(empty, { maxBytes: 1023 })),
  }).toEqual({ at: "accepted", over: "limit" });
});

// Kills: dropping the limit check, so a negative or NaN maxFiles or a NaN maxBytes removes a cap.
test("throws on a limit that is not a non-negative safe integer", async () => {
  const tar = await exportTar(one);
  const thrown = async (options: object): Promise<string> => {
    try {
      await read(tar, options);
      return "accepted";
    } catch (error) {
      return error instanceof RangeError ? error.message : "other";
    }
  };
  const invalid = "Invalid export tar limit";
  expect({
    negativeFiles: await thrown({ maxFiles: -1 }),
    nanFiles: await thrown({ maxFiles: Number.NaN }),
    fractionFiles: await thrown({ maxFiles: 1.5 }),
    nanBytes: await thrown({ maxBytes: Number.NaN }),
    infiniteBytes: await thrown({ maxBytes: Number.POSITIVE_INFINITY }),
    valid: await thrown({ maxFiles: 1, maxBytes: tar.length }),
  }).toEqual({
    negativeFiles: invalid,
    nanFiles: invalid,
    fractionFiles: invalid,
    nanBytes: invalid,
    infiniteBytes: invalid,
    valid: "accepted",
  });
});

// Kills: leaving the source's iterator suspended when the reader refuses the body or onData throws,
// so a generator's finally block, which releases the connection, never runs.
test("returns the source when it refuses the body or onData throws", async () => {
  const tar = await exportTar(one);
  const closed: string[] = [];
  async function* tracked(label: string): AsyncGenerator<Uint8Array> {
    try {
      yield* chunked(tar, 512);
    } finally {
      closed.push(label);
    }
  }
  const failure = async (run: Promise<unknown>): Promise<string> => {
    try {
      await run;
      return "accepted";
    } catch (error) {
      return error instanceof Error ? error.message : "other";
    }
  };
  expect({
    refused: await failure(readExportTar(tracked("refused"), { maxFiles: 0 })),
    thrown: await failure(
      readExportTar(tracked("thrown"), {
        onData: () => {
          throw new Error("sink failed");
        },
      }),
    ),
    accepted: await failure(readExportTar(tracked("accepted"))),
    closed,
  }).toEqual({
    refused: "Not an export tar: limit",
    thrown: "sink failed",
    accepted: "accepted",
    closed: ["refused", "thrown", "accepted"],
  });
});

interface Probe {
  source: AsyncIterable<Uint8Array>;
  returns: () => number;
}

// A hand-written iterator, unlike a generator, still runs return() after it has ended, so it shows
// whether the reader returns a finished source. Its return() rejects when `failReturn` is set.
function probe(tar: Uint8Array, failReturn: boolean): Probe {
  let offset = 0;
  let returns = 0;
  const iterator: AsyncIterator<Uint8Array> = {
    next: () => {
      if (offset >= tar.length) return Promise.resolve({ done: true, value: undefined });
      const value = tar.subarray(offset, offset + 512);
      offset += value.length;
      return Promise.resolve({ done: false, value });
    },
    return: () => {
      returns += 1;
      if (failReturn) return Promise.reject(new Error("cancel failed"));
      return Promise.resolve({ done: true, value: undefined });
    },
  };
  return { source: { [Symbol.asyncIterator]: () => iterator }, returns: () => returns };
}

// Kills: returning a source that has already ended, which a hand-written iterator's return() sees,
// and letting a rejected return() replace the refusal that caused it.
test("never returns an ended source and keeps the refusal when the return fails", async () => {
  const tar = await exportTar(one);
  const ended = probe(tar, false);
  const accepted = (await readExportTar(ended.source)).length;
  const refusedSource = probe(tar, true);
  let refused = "accepted";
  try {
    await readExportTar(refusedSource.source, { maxFiles: 0 });
  } catch (error) {
    refused = error instanceof Error ? error.message : "other";
  }
  expect({
    accepted,
    endedReturns: ended.returns(),
    refused,
    refusedReturns: refusedSource.returns(),
  }).toEqual({
    accepted: 1,
    endedReturns: 0,
    refused: "Not an export tar: limit",
    refusedReturns: 1,
  });
});
