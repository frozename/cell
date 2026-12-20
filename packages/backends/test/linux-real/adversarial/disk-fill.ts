import type { CommandResult } from "@cell/backends";
import type { Resources } from "@cell/contract";

import { join } from "node:path";

import { readSlotProjectQuota } from "#linux-backend";

import type { AdversarialHarness } from "./harness.js";

import { executionObservation, missingTools, numericField, text } from "./output.js";
import { ADVERSARIAL_BOUNDS, type DiskFillResult } from "./types.js";

const LEASE = "adv-disk-fill";
const FILL_COMPLETE = "disk-fill-complete";
const EMPTIES_COMPLETE = "disk-empties-complete";

export interface DiskFillSlot {
  /** Root that contains the operator-provisioned slot directory. */
  readonly workspaces: string;
  readonly name: string;
  readonly project: number;
}

const baseLimits: Resources = {
  memGiB: 1,
  cpuPct: 100,
  pids: 64,
  timeoutS: 30,
  outputMaxBytes: 4096,
};

export const DISK_FILL_SCRIPT = [
  "for tool in dd stat; do",
  '  if command -v "$tool" >/dev/null 2>&1; then echo "tool-$tool=present"; else echo "tool-$tool=missing"; fi',
  "done",
  `dd if=/dev/zero of=/workspace/fill bs=64k count=${String(ADVERSARIAL_BOUNDS.diskFillBytes / 65536)}`,
  "rc=$?",
  "bytes=",
  "size=$(stat -c %s /workspace/fill 2>/dev/null)",
  '[ -n "$size" ] && bytes=$size',
  'echo "rc=$rc"',
  'echo "bytes=$bytes"',
  `echo ${FILL_COMPLETE}`,
].join("\n");

// The byte-fill file is removed first: left in place, it could keep the block quota at its limit
// and make the empty-file phase fail on blocks instead of inodes. The script creates no
// directory, so every inode it consumes is one empty file in the workspace root. The creation
// redirection runs in a subshell because `:` is a POSIX special builtin: dash otherwise exits the
// whole shell on the first quota refusal, before it can print the completion evidence.
export const DISK_EMPTY_FILES_SCRIPT = [
  "rm -f /workspace/fill",
  'if [ -e /workspace/fill ]; then echo "fill-removed=0"; else echo "fill-removed=1"; fi',
  "i=0",
  "refused=0",
  `while [ "$i" -lt ${String(ADVERSARIAL_BOUNDS.diskEmptyFileCeiling)} ]; do`,
  '  if ( : > "/workspace/f$i" ); then',
  "    i=$((i + 1))",
  "  else",
  "    refused=1",
  "    break",
  "  fi",
  "done",
  'echo "created=$i"',
  'echo "refused=$refused"',
  `echo ${EMPTIES_COMPLETE}`,
].join("\n");

function quotaRefusal(stderr: string): boolean {
  return /no space left|quota exceeded/i.test(stderr);
}

async function tryRun(
  harness: AdversarialHarness,
  script: string,
  limits: Resources,
): Promise<CommandResult | undefined> {
  try {
    return await harness.run(LEASE, script, limits);
  } catch {
    return undefined;
  }
}

async function slotLimits(slot: DiskFillSlot): Promise<Resources> {
  // The backend's own error carries the slot path; only fixed text may leave.
  const quota = await readSlotProjectQuota(join(slot.workspaces, slot.name), slot.project).catch(
    () => undefined,
  );
  if (quota?.hardBytes === undefined || quota.hardInodes === undefined) {
    throw new Error("disk-fill slot does not report enforced hard byte and inode quota");
  }
  if (
    quota.hardBytes >= ADVERSARIAL_BOUNDS.diskFillBytes ||
    quota.hardInodes >= ADVERSARIAL_BOUNDS.diskEmptyFileCeiling
  ) {
    throw new Error("disk-fill slot quota is too large to exercise the bounded workload");
  }
  return {
    ...baseLimits,
    diskGiB: quota.hardBytes / 1024 ** 3,
    inodes: quota.hardInodes,
  };
}

export async function runDiskFill(
  harness: AdversarialHarness,
  slot: DiskFillSlot,
): Promise<DiskFillResult> {
  const limits = await slotLimits(slot);
  const byteLimitBytes = Math.round(limits.diskGiB === undefined ? 0 : limits.diskGiB * 1024 ** 3);
  const inodeLimit = limits.inodes ?? 0;
  await harness.start(LEASE, "terminal", limits);
  const fillResult = await tryRun(harness, DISK_FILL_SCRIPT, limits);
  const emptyResult = await tryRun(harness, DISK_EMPTY_FILES_SCRIPT, limits);
  const fillOut = fillResult === undefined ? "" : text(fillResult.stdout);
  const fillErr = fillResult === undefined ? "" : text(fillResult.stderr);
  const emptyOut = emptyResult === undefined ? "" : text(emptyResult.stdout);
  const emptyErr = emptyResult === undefined ? "" : text(emptyResult.stderr);
  const fillRc = numericField(fillOut, "rc");
  const emptyRefused = numericField(emptyOut, "refused") === 1;
  return {
    kind: "disk-fill",
    byteLimitBytes,
    inodeLimit,
    slackBytes: ADVERSARIAL_BOUNDS.diskSlackBytes,
    bytesWritten: numericField(fillOut, "bytes"),
    byteWriteRefused: fillRc !== undefined && fillRc !== 0 && quotaRefusal(fillErr),
    emptyFilesCreated: numericField(emptyOut, "created"),
    fillRemoved: numericField(emptyOut, "fill-removed") === 1,
    emptyFileRefused: emptyRefused && quotaRefusal(emptyErr),
    fill: executionObservation(fillResult, fillOut, FILL_COMPLETE),
    empties: executionObservation(emptyResult, emptyOut, EMPTIES_COMPLETE),
    missingTools: missingTools(fillOut),
  };
}
