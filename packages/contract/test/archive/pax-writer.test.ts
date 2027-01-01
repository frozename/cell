import {
  exportArchiveBytes,
  MAX_TRANSFER_BYTES,
  prepareArchive,
  prepareExportArchive,
} from "@cell/contract";
import { expect, test } from "bun:test";

const encoder = new TextEncoder();
const longPath = `.cell-export/${"z".repeat(120)}/${"f".repeat(110)}.csv`;
const files = [
  { path: ".cell-export/a.csv", data: encoder.encode("id,value\nsample,1\n") },
  { path: ".cell-export/empty.txt", data: new Uint8Array() },
  { path: ".cell-export/padded.bin", data: new Uint8Array(513).fill(7) },
  { path: longPath, data: encoder.encode("long\n") },
];

async function collect(source: AsyncIterable<Uint8Array>): Promise<Uint8Array> {
  const chunks: Uint8Array[] = [];
  for await (const chunk of source) chunks.push(chunk);
  return Uint8Array.from(chunks.flatMap((chunk) => Array.from(chunk)));
}

function field(header: Uint8Array, offset: number, length: number): string {
  return new TextDecoder().decode(header.subarray(offset, offset + length)).split("\0")[0] ?? "";
}

type Header = { type: string; mode: string; uid: string; gid: string; mtime: string };

/** Walks the tar record by record and returns every non-zero header. */
function headers(tar: Uint8Array): Header[] {
  const result: Header[] = [];
  for (let offset = 0; offset + 512 <= tar.length;) {
    const header = tar.subarray(offset, offset + 512);
    const size = Number.parseInt(field(header, 124, 12) || "0", 8);
    if (header.some((byte) => byte !== 0)) {
      result.push({
        type: field(header, 156, 1),
        mode: field(header, 100, 8),
        uid: field(header, 108, 8),
        gid: field(header, 116, 8),
        mtime: field(header, 136, 12),
      });
    }
    offset += 512 + Math.ceil(size / 512) * 512;
  }
  return result;
}

// Kills: an export archive that carries directory or symlink entries, or host-derived metadata.
test("writes only regular-file members with fixed metadata", async () => {
  const tar = await collect(prepareExportArchive(files).stream());
  const members = headers(tar).filter(({ type }) => type !== "x");
  expect(members).toHaveLength(files.length);
  for (const member of members) {
    expect(member).toEqual({
      type: "0",
      mode: "0000644",
      uid: "0000000",
      gid: "0000000",
      mtime: "00000000000",
    });
  }
  expect(headers(tar).filter(({ type }) => type === "x")).toHaveLength(1);
});

// Kills: export mode drifting from the generic writer's encoding of a 0644, epoch-zero file.
test("emits the generic writer's bytes for 0644 files at mtime zero", async () => {
  const generic = prepareArchive(
    files.map(({ path, data }) => ({ path, type: "file" as const, mode: 0o644, mtime: 0, data })),
  );
  const exported = prepareExportArchive(files);
  expect(exported.bytes).toBe(generic.bytes);
  expect(await collect(exported.stream())).toEqual(await collect(generic.stream()));
});

// Kills: depending on call order, time or host state when producing export bytes.
test("is deterministic", async () => {
  expect(await collect(prepareExportArchive(files).stream())).toEqual(
    await collect(prepareExportArchive(files).stream()),
  );
});

// Kills: a size function that ignores PAX records, block padding or the trailer.
test("computes the archive size from paths and sizes alone", async () => {
  const sized = files.map(({ path, data }) => ({ path, size: data.length }));
  const prepared = prepareExportArchive(files);
  expect(exportArchiveBytes(sized)).toBe(prepared.bytes);
  expect(exportArchiveBytes(sized)).toBe((await collect(prepared.stream())).length);
  expect(exportArchiveBytes([])).toBe(1024);
  expect(exportArchiveBytes([{ path: ".cell-export/a", size: 1 }])).toBe(2048);
  expect(exportArchiveBytes([{ path: ".cell-export/a", size: 512 }])).toBe(2048);
  expect(exportArchiveBytes([{ path: ".cell-export/a", size: 513 }])).toBe(2560);
});

// Kills: accepting unsorted, duplicate or unsafe selections, or leaving the order to the caller.
test("rejects unsorted, duplicate and unsafe paths", () => {
  const data = new Uint8Array();
  for (const paths of [
    [".cell-export/b", ".cell-export/a"],
    [".cell-export/a", ".cell-export/a"],
    ["../outside"],
    ["/absolute"],
    [".cell-export/a\\b"],
  ]) {
    expect(() => prepareExportArchive(paths.map((path) => ({ path, data })))).toThrow(
      /path or order/,
    );
    expect(() => exportArchiveBytes(paths.map((path) => ({ path, size: 0 })))).toThrow(
      /path or order/,
    );
  }
});

// Kills: a size function that accepts sizes no regular file can have, or passes the transfer cap.
test("rejects invalid sizes and archives over the transfer cap", () => {
  for (const size of [-1, 1.5, Number.NaN]) {
    expect(() => exportArchiveBytes([{ path: ".cell-export/a", size }])).toThrow(
      /Invalid archive file size/,
    );
  }
  expect(() =>
    exportArchiveBytes([{ path: ".cell-export/a", size: MAX_TRANSFER_BYTES - 1536 }]),
  ).not.toThrow();
  expect(() =>
    exportArchiveBytes([{ path: ".cell-export/a", size: MAX_TRANSFER_BYTES - 1535 }]),
  ).toThrow(/size limit/);
});

// Kills: treating a member without bytes as an empty file instead of refusing it.
test("rejects a member without file bytes", () => {
  expect(() => prepareExportArchive([{ path: ".cell-export/a", data: "x" as never }])).toThrow(
    /file data/,
  );
});
