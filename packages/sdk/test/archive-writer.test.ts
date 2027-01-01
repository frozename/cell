import * as contract from "@cell/contract";
import { MAX_TRANSFER_BYTES } from "@cell/contract";
import { prepareArchive } from "@cell/sdk";
import { expect, test } from "bun:test";
import { createHash } from "node:crypto";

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

// Kills: depending on host metadata or time when producing archive bytes.
test("is deterministic", async () => {
  expect(await collect(prepareArchive(entries).stream())).toEqual(
    await collect(prepareArchive(entries).stream()),
  );
});

// The digest was taken from the SDK writer before it moved into @cell/contract.
// Kills: any change to the bytes the SDK writer emits for directories, long paths, fractional
// mtimes, empty files and symlinks.
test("keeps the mixed-entry archive bytes pinned", async () => {
  const prepared = prepareArchive(entries);
  const data = await collect(prepared.stream());
  expect(prepared.bytes).toBe(4608);
  expect(createHash("sha256").update(data).digest("hex")).toBe(
    "aedb56614821d8b9d0895da852e46c6ebde59af3278c14d43f51d975ed26a278",
  );
});

// Kills: the SDK keeping its own writer copy, which could drift from the one the node uses.
test("re-exports the contract writer rather than a copy", () => {
  expect(prepareArchive).toBe(contract.prepareArchive);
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
    let error: unknown;
    try {
      await collect(prepareArchive(input).stream());
    } catch (caught: unknown) {
      error = caught;
    }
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
      prepareArchive([
        { path: "a", type: "file", mode: 0o644, mtime: 0, data: new TextEncoder().encode("hi") },
      ]).stream(),
    ),
  ).toEqual(expected);
});

// Kills: omitting the entry count, metadata, or wire size limits.
test("rejects archives beyond reader limits before emitting bytes", async () => {
  const directory = { path: "x", type: "directory" as const, mode: 0, mtime: 0 };
  const cases = [
    Array.from({ length: 100_001 }, (_, index) => ({
      ...directory,
      path: String(index).padStart(6, "0"),
    })),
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
    const outcome = await Promise.resolve()
      .then(() => prepareArchive(input).stream()[Symbol.asyncIterator]().next())
      .catch((error: unknown) => error);
    expect(outcome).toBeInstanceOf(Error);
  }
});

// Kills: hiding the prepared archive API or deferring validation until streaming.
test("prepares an archive eagerly with its exact wire size", async () => {
  const result = prepareArchive(entries);
  const data = await collect(result.stream());
  expect(result.bytes).toBe(data.length);
  expect(data).toEqual(await collect(prepareArchive(entries).stream()));
  expect(() => prepareArchive([...entries].reverse())).toThrow();
  expect(prepareArchive([]).bytes).toBe(1024);
});

// Kills: keeping archive writer quotas fixed to the node reader's limits.
test("accepts explicit writer policy limits", () => {
  const input = [{ path: "x".repeat(1024 * 1024), type: "directory" as const, mode: 0, mtime: 0 }];
  expect(MAX_TRANSFER_BYTES).toBe(512 * 1024 * 1024);
  expect(
    prepareArchive(input, { maxEntries: 2, maxPaxMetadataBytes: 2 * 1024 * 1024 }).bytes,
  ).toBeGreaterThan(1024 * 1024);
  expect(() =>
    prepareArchive(input, { maxEntries: 0, maxPaxMetadataBytes: 2 * 1024 * 1024 }),
  ).toThrow();
  expect(() => prepareArchive(input, { maxEntries: 2, maxPaxMetadataBytes: 10 })).toThrow();
  const many = Array.from({ length: 100_001 }, (_, index) => ({
    path: String(index).padStart(6, "0"),
    type: "directory" as const,
    mode: 0,
    mtime: 0,
  }));
  expect(prepareArchive(many, { maxEntries: 100_001 }).bytes).toBe(1024 + 100_001 * 512);
});

// Kills: scanning every prefix boundary after a slash-dense long path can no longer produce a USTAR split.
test("handles slash-dense paths without unbounded prefix searches", () => {
  const path = `${"a/".repeat(500_000)}x`;
  const prepared = prepareArchive([{ path, type: "directory", mode: 0, mtime: 0 }]);
  expect(prepared.bytes).toBeGreaterThan(path.length);
});

// Kills: treating unknown or incomplete entry variants as files or directories.
test("rejects malformed entry variants clearly", () => {
  for (const entry of [
    { path: "a", type: "other", mode: 0, mtime: 0 },
    { path: "a", type: "file", mode: 0, mtime: 0 },
    { path: "a", type: "symlink", mode: 0, mtime: 0 },
  ]) {
    expect(() => prepareArchive([entry as never])).toThrow(/entry type|file data|symlink target/i);
  }
});

// Kills: emitting a symlink whose empty target is indistinguishable from a missing target.
test("rejects empty symlink targets", () => {
  expect(() =>
    prepareArchive([{ path: "a", type: "symlink", mode: 0, mtime: 0, link: "" }]),
  ).toThrow(/symlink target/i);
  expect(() =>
    prepareArchive([{ path: "b", type: "symlink", mode: 0, mtime: 0, link: "../target" }]),
  ).not.toThrow();
});

// Kills: dropping the USTAR prefix field when a valid path can be split within both field widths.
test("uses the USTAR prefix split for long paths", () => {
  const prepared = prepareArchive([
    { path: `${"p".repeat(120)}/${"n".repeat(90)}`, type: "directory", mode: 0, mtime: 0 },
  ]);
  expect(prepared.bytes).toBe(1536);
});

// Kills: omitting the PAX linkpath record for symlink targets wider than the USTAR link field.
test("writes a PAX linkpath record for long targets", async () => {
  const target = "t".repeat(120);
  const data = await collect(
    prepareArchive([{ path: "a", type: "symlink", mode: 0, mtime: 0, link: target }]).stream(),
  );
  expect(new TextDecoder().decode(data)).toContain(`linkpath=${target}\n`);
});

// Kills: overflowing the USTAR mtime field without carrying the value in PAX metadata.
test("writes PAX mtime when seconds exceed the USTAR field", async () => {
  const mtime = (0o77777777777 + 1) * 1000;
  const data = await collect(
    prepareArchive([{ path: "a", type: "directory", mode: 0, mtime }]).stream(),
  );
  expect(new TextDecoder().decode(data)).toContain(`mtime=${String(mtime / 1000)}.000\n`);
});
