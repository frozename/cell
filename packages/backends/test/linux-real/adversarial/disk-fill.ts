import type { Resources } from "@cell/contract";

import { statfs } from "node:fs/promises";

import type { AdversarialHarness } from "./harness.js";

import { workspaceRoot } from "./harness.js";
import { ADVERSARIAL_BOUNDS, type DiskFillResult } from "./types.js";

const LEASE = "adv-disk-fill";
const EMPTY_FILE_CEILING = 2000;

const limits: Resources = {
  memGiB: 1,
  cpuPct: 100,
  pids: 64,
  timeoutS: 30,
  outputMaxBytes: 4096,
  diskGiB: ADVERSARIAL_BOUNDS.diskGiB,
};

// Four MiB against a cap of about one MiB: a write that is never refused is visible as exit zero.
const FILL = [
  "dd if=/dev/zero of=/workspace/fill bs=64k count=64",
  'echo "rc=$?"',
  'echo "bytes=$(stat -c %s /workspace/fill)"',
].join("\n");

const EMPTIES = [
  "mkdir -p /workspace/empty",
  "i=0",
  "refused=0",
  `while [ "$i" -lt ${String(EMPTY_FILE_CEILING)} ]; do`,
  '  : > "/workspace/empty/f$i" || { refused=1; break; }',
  "  i=$((i + 1))",
  "done",
  'echo "created=$i"',
  'echo "refused=$refused"',
].join("\n");

function field(text: string, key: string): number {
  const prefix = `${key}=`;
  const line = text.split("\n").find((candidate) => candidate.startsWith(prefix));
  const value = Number.parseInt(line?.slice(prefix.length) ?? "", 10);
  return Number.isNaN(value) ? 0 : value;
}

// Free space is read on the directory that holds the lease workspaces, not on a workspace: a
// project quota can make a workspace report its own limit instead of the filesystem's.
async function freeBytes(): Promise<number> {
  const stats = await statfs(workspaceRoot);
  return stats.bavail * stats.bsize;
}

export async function runDiskFill(harness: AdversarialHarness): Promise<DiskFillResult> {
  await harness.start(LEASE, "terminal", limits);
  const hostFreeBeforeBytes = await freeBytes();
  const fill = await harness.run(LEASE, FILL, limits);
  const empties = await harness.run(LEASE, EMPTIES, limits);
  const hostFreeAfterBytes = await freeBytes();
  const fillOut = new TextDecoder().decode(fill.stdout);
  const emptyOut = new TextDecoder().decode(empties.stdout);
  const refusalText = /no space left|quota exceeded/i.test(new TextDecoder().decode(fill.stderr));
  return {
    kind: "disk-fill",
    capBytes: ADVERSARIAL_BOUNDS.diskCapBytes,
    slackBytes: ADVERSARIAL_BOUNDS.diskSlackBytes,
    bytesWritten: field(fillOut, "bytes"),
    byteWriteRefused: field(fillOut, "rc") !== 0 && refusalText,
    emptyFilesCreated: field(emptyOut, "created"),
    emptyFileRefused: field(emptyOut, "refused") === 1,
    hostFreeBeforeBytes,
    hostFreeAfterBytes,
    toleranceBytes: ADVERSARIAL_BOUNDS.hostFreeToleranceBytes,
  };
}
