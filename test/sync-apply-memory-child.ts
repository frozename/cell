import type { ManifestEntry } from "@cell/contract";

import { type LeaseState, readEnv, TarArchiveReader, WorkspaceSync } from "@cell/executor";
import { createHash } from "node:crypto";

const payloadByte = 120;
const hashChunkBytes = 1024 * 1024;

function bodySize(): number {
  const configured = readEnv("CELL_SYNC_APPLY_MEMORY_MIB");
  if (configured === undefined || configured === "64") return 64 * 1024 * 1024;
  if (configured === "512") return 512 * 1024 * 1024;
  throw new TypeError("CELL_SYNC_APPLY_MEMORY_MIB must be 64 or 512");
}

function repeatedByteSha256(size: number): string {
  const hash = createHash("sha256");
  const chunk = new Uint8Array(Math.min(hashChunkBytes, size));
  chunk.fill(payloadByte);
  let remaining = size;
  while (remaining > 0) {
    const count = Math.min(chunk.length, remaining);
    hash.update(chunk.subarray(0, count));
    remaining -= count;
  }
  return hash.digest("hex");
}

function put(header: Uint8Array, offset: number, value: string): void {
  header.set(new TextEncoder().encode(value), offset);
}

function octal(header: Uint8Array, offset: number, length: number, value: number): void {
  put(header, offset, value.toString(8).padStart(length - 1, "0") + "\0");
}

function writeHeader(header: Uint8Array, name: string, size: number, type = "0"): void {
  put(header, 0, name);
  octal(header, 100, 8, 0o644);
  octal(header, 108, 8, 0);
  octal(header, 116, 8, 0);
  octal(header, 124, 12, size);
  octal(header, 136, 12, 0);
  put(header, 156, type);
  put(header, 257, "ustar\0" + "00");
  header.fill(32, 148, 156);
  const checksum = header.reduce((sum, byte) => sum + byte, 0);
  put(header, 148, checksum.toString(8).padStart(6, "0") + "\0 ");
}

function singleFileArchive(size: number): Uint8Array {
  const archive = new Uint8Array(1536 + Math.ceil(size / 512) * 512);
  writeHeader(archive.subarray(0, 512), "payload", size);
  archive.fill(payloadByte, 512, 512 + size);
  return archive;
}

interface Upload {
  readonly manifest: ManifestEntry[];
  readonly archive: () => Uint8Array;
}

function singleFile(): Upload {
  const size = bodySize() - 1536;
  const entry = { path: "payload", type: "file", size, mtime: 0, mode: 0o644 } as const;
  return {
    manifest: [{ ...entry, sha256: repeatedByteSha256(size) }],
    archive: () => singleFileArchive(size),
  };
}

const smallFiles = 50_000;
const extendedTime = "13 mtime=1.5\n";

/** Empty files, each with an extended header, as a writer sends times below a second. */
function manySmallFiles(): Upload {
  const name = (index: number): string => `file-${String(index).padStart(5, "0")}`;
  const sha256 = repeatedByteSha256(0);
  return {
    manifest: Array.from({ length: smallFiles }, (_, index) => {
      return { path: name(index), type: "file", size: 0, mtime: 1500, mode: 0o644, sha256 };
    }),
    archive: (): Uint8Array => {
      const archive = new Uint8Array((3 * smallFiles + 2) * 512);
      for (let index = 0; index < smallFiles; index += 1) {
        const member = archive.subarray(3 * index * 512, 3 * (index + 1) * 512);
        writeHeader(member.subarray(0, 512), "pax", extendedTime.length, "x");
        put(member, 512, extendedTime);
        writeHeader(member.subarray(1024), name(index), 0);
      }
      return archive;
    },
  };
}

const upload = process.argv[2] === "entries" ? manySmallFiles() : singleFile();
const sync = new WorkspaceSync(
  () => 0,
  () => "plan",
  {
    removeEntries: (): Promise<void> => Promise.resolve(),
    installEntries: (): Promise<void> => Promise.resolve(),
  },
  () => Promise.resolve({ commit: () => true }),
  [],
  true,
);
const leaseState = (): LeaseState => ({ state: "active", expiresAt: 100 });
const plan = await sync.plan("lease", leaseState, upload.manifest);

Bun.gc(true);
const baseline = process.memoryUsage().rss;
const body = upload.archive();
const afterBody = process.memoryUsage().rss;
const archive = TarArchiveReader.takingOwnershipOf(body);
let counted = 0;
await archive.inspectOwned(undefined, undefined, (bytes) => {
  counted += bytes;
  return true;
});
await sync.apply(
  "lease",
  leaseState,
  new AbortController().signal,
  plan.planId,
  body.length,
  archive,
);
const peak = process.resourceUsage().maxRSS * 1024;
process.stdout.write(
  `${String(baseline)}\n${String(afterBody)}\n${String(peak)}\n${String(body.length)}\n${String(counted)}\n`,
);
