import { TarArchiveReader } from "@cell/executor";
import { prepareArchive } from "@cell/sdk";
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

// This round-trip stays at the repository root because it verifies the SDK writer against the executor reader.
// Kills: losing PAX path or millisecond metadata, file contents, types, or link targets.
test("round trips ordered entries", async () => {
  const { entries: result } = await new TarArchiveReader(prepareArchive(entries).stream()).read();
  expect(result.map(({ path, type, mode }) => ({ path, type, mode }))).toEqual(
    entries.map(({ path, type, mode }) => ({ path, type, mode })),
  );
  expect(result[1]?.mtime).toBe("1.234");
  expect(result[1]?.data).toEqual(Uint8Array.of(1, 2));
  expect(result[2]?.data).toEqual(new Uint8Array());
  expect(result[3]?.link).toBe("dir/target");
});

// Kills: a node limit on PAX values or metadata that the longest paths, links and times pass.
test("the reader accepts the longest entries the writer can describe", async () => {
  const longest = (index: number): string =>
    `${String(index).padStart(4, "0")}/${"d".repeat(249)}/`.padEnd(3840, `${"d".repeat(255)}/`) +
    "f".repeat(255);
  const input = Array.from({ length: 2000 }, (_, index) => ({
    path: longest(index),
    type: "symlink" as const,
    mode: 0o777,
    mtime: Number.MAX_SAFE_INTEGER,
    link: "l".repeat(4095),
  }));
  expect(input[0]?.path).toHaveLength(4095);
  const body = new Uint8Array(await new Response(prepareArchive(input).stream()).arrayBuffer());
  const { entries: result } = await TarArchiveReader.takingOwnershipOf(body).read();
  expect(result.map(({ path, link }) => ({ path, link }))).toEqual(
    input.map(({ path, link }) => ({ path, link })),
  );
});
