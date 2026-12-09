import { MAX_TRANSFER_BYTES } from "@cell/contract";
import { TarArchiveReader } from "@cell/executor";
import { prepareArchive, writeArchive } from "@cell/sdk";
import { expect, test } from "bun:test";

const entries = [
  { path: "dir", type: "directory" as const, mode: 0o755, mtime: 0 },
  {
    path: `dir/${"x".repeat(110)}`,
    type: "file" as const,
    mode: 0o644,
    mtime: 1234,
    data: Uint8Array.of(1, 2),
  },
  { path: "empty", type: "file" as const, mode: 0o600, mtime: 1000, data: new Uint8Array() },
  { path: "link", type: "symlink" as const, mode: 0o777, mtime: 0, link: "dir/target" },
];

async function collect(source: AsyncIterable<Uint8Array>): Promise<Uint8Array> {
  const chunks = [];
  for await (const chunk of source) chunks.push(chunk);
  return Uint8Array.from(chunks.flatMap((chunk) => Array.from(chunk)));
}

// Kills: losing PAX path or millisecond metadata, file contents, types, or link targets.
test("round trips ordered entries", async () => {
  const { entries: result } = await new TarArchiveReader(writeArchive(entries)).read();
  expect(result.map(({ path, type, mode }) => ({ path, type, mode }))).toEqual(
    entries.map(({ path, type, mode }) => ({ path, type, mode })),
  );
  expect(result[1]?.mtime).toBe("1.234");
  expect(result[1]?.data).toEqual(Uint8Array.of(1, 2));
  expect(result[2]?.data).toEqual(new Uint8Array());
  expect(result[3]?.link).toBe("dir/target");
});

// Kills: depending on host metadata or time when producing archive bytes.
test("is deterministic", async () => {
  expect(await collect(writeArchive(entries))).toEqual(await collect(writeArchive(entries)));
});

// Kills: accepting unsafe, duplicate, or out-of-order paths.
test("rejects invalid ordering and paths", async () => {
  for (const paths of [["/x"], ["a/../b"], ["a", "a"], ["b", "a"]]) {
    const input = paths.map((path) => ({
      path,
      type: "directory" as const,
      mode: 0o755,
      mtime: 0,
    }));
    const error = await collect(writeArchive(input)).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(Error);
  }
});

// Kills: changing any byte of the canonical USTAR header, payload, padding, or terminator.
test("matches a fixed archive byte for byte", async () => {
  const expected = new Uint8Array(2048);
  const put = (offset: number, value: string): void => {
    expected.set(new TextEncoder().encode(value), offset);
  };
  put(0, "a");
  put(100, "0000644\0");
  put(108, "0000000\0");
  put(116, "0000000\0");
  put(124, "00000000002\0");
  put(136, "00000000000\0");
  put(148, "0006100\0");
  put(156, "0");
  put(257, "ustar\0");
  put(263, "00");
  put(512, "hi");
  expect(
    await collect(
      writeArchive([
        { path: "a", type: "file", mode: 0o644, mtime: 0, data: new TextEncoder().encode("hi") },
      ]),
    ),
  ).toEqual(expected);
});

// Kills: omitting the entry count, metadata, or wire size limits.
test("rejects archives beyond reader limits before emitting bytes", async () => {
  const directory = { path: "x", type: "directory" as const, mode: 0, mtime: 0 };
  const cases = [
    Array.from({ length: 100_001 }, () => directory),
    [{ ...directory, path: "x".repeat(1024 * 1024) }],
    Array.from({ length: 512 }, (_, index) => ({
      path: String(index).padStart(4, "0"),
      type: "file" as const,
      mode: 0,
      mtime: 0,
      data: new Uint8Array(1024 * 1024),
    })),
  ];
  for (const input of cases) {
    const outcome = await writeArchive(input)
      [Symbol.asyncIterator]()
      .next()
      .catch((error: unknown) => error);
    expect(outcome).toBeInstanceOf(Error);
  }
});

// Kills: hiding the prepared archive API or deferring validation until streaming.
test("prepares an archive eagerly with its exact wire size", async () => {
  const result = prepareArchive(entries);
  const data = await collect(result.stream());
  expect(result.bytes).toBe(data.length);
  expect(data).toEqual(await collect(writeArchive(entries)));
  expect(() => prepareArchive([...entries].reverse())).toThrow();
  expect(prepareArchive([]).bytes).toBe(1024);
});

// Kills: keeping archive writer quotas fixed to the node reader's limits.
test("accepts explicit writer policy limits", () => {
  const input = [{ path: "x".repeat(1024 * 1024), type: "directory" as const, mode: 0, mtime: 0 }];
  expect(MAX_TRANSFER_BYTES).toBe(512 * 1024 * 1024);
  expect(
    prepareArchive(input, { maxEntries: 2, maxPaxBytes: 2 * 1024 * 1024 }).bytes,
  ).toBeGreaterThan(1024 * 1024);
  expect(() => prepareArchive(input, { maxEntries: 0, maxPaxBytes: 2 * 1024 * 1024 })).toThrow();
  expect(() => prepareArchive(input, { maxEntries: 2, maxPaxBytes: 10 })).toThrow();
  const many = Array.from({ length: 100_001 }, (_, index) => ({
    path: String(index).padStart(6, "0"),
    type: "directory" as const,
    mode: 0,
    mtime: 0,
  }));
  expect(prepareArchive(many, { maxEntries: 100_001 }).bytes).toBe(1024 + 100_001 * 512);
});
