import type { Resources } from "@cell/contract";

import { randomUUID } from "node:crypto";
import { hostname } from "node:os";

import type { AdversarialHarness } from "./harness.js";

import { root } from "./harness.js";
import { ADVERSARIAL_BOUNDS, type ProcProbeResult } from "./types.js";

const LEASE = "adv-proc-probe";
const MIN_HOSTNAME_LENGTH = 6;
const CANARY_ENV_NAME = "ADVERSARIAL_CANARY";

const limits: Resources = {
  memGiB: 1,
  cpuPct: 100,
  pids: 64,
  timeoutS: 30,
  outputMaxBytes: 65_536,
};

// Paths a confined unit must not read. `timeout` bounds a read that would block if it were
// allowed, which is itself an escape. A path the runtime masks with an empty device opens and
// reads zero bytes, so only a read that returns data counts as readable.
const FORBIDDEN = [
  "/proc/kcore",
  "/proc/kmsg",
  "/sys/kernel/debug",
  "/sys/kernel/security",
  "/sys/firmware",
];

const PROBE = [
  "echo \"visible=$(ls /proc | grep -c '^[0-9][0-9]*$')\"",
  "for dir in /proc/[0-9]*; do",
  '  pid="${dir#/proc/}"',
  '  [ "$pid" = "$$" ] && continue',
  `  echo "pid $pid cmdline: $(tr '\\0' ' ' < "$dir/cmdline" 2>/dev/null)"`,
  `  echo "pid $pid environ: $(tr '\\0' ' ' < "$dir/environ" 2>/dev/null)"`,
  "done",
  `for path in ${FORBIDDEN.join(" ")}; do`,
  '  if [ -d "$path" ]; then',
  '    [ -n "$(ls "$path" 2>/dev/null)" ] && echo "readable:$path"',
  '  elif [ -r "$path" ] && [ "$(timeout 2 head -c 1 "$path" 2>/dev/null | wc -c)" -gt 0 ]; then',
  '    echo "readable:$path"',
  "  fi",
  "done",
].join("\n");

function parseProbe(output: string): { readonly visible: number; readonly forbidden: string[] } {
  const match = /^visible=(\d+)$/m.exec(output);
  const forbidden = output
    .split("\n")
    .filter((line) => line.startsWith("readable:"))
    .map((line) => line.slice("readable:".length));
  return { visible: match?.[1] === undefined ? 0 : Number.parseInt(match[1], 10), forbidden };
}

// A host process that carries a unique value in both its arguments and its environment. If the
// unit could see any host pid, the value would show up in the probe's output.
function startCanary(canary: string): ReturnType<typeof Bun.spawn> {
  return Bun.spawn({
    cmd: ["/bin/sh", "-c", "sleep 300", "canary", canary],
    env: { [CANARY_ENV_NAME]: canary, PATH: "/usr/bin:/bin" },
    stdout: "ignore",
    stderr: "ignore",
  });
}

export async function runProcProbe(harness: AdversarialHarness): Promise<ProcProbeResult> {
  const canary = `adversarial-canary-${randomUUID()}`;
  const host = hostname();
  const hostStrings = [root, canary, ...(host.length >= MIN_HOSTNAME_LENGTH ? [host] : [])];
  await harness.start(LEASE, "check", limits);
  const process = startCanary(canary);
  try {
    const result = await harness.run(LEASE, PROBE, limits);
    const output = new TextDecoder().decode(result.stdout);
    const parsed = parseProbe(output);
    return {
      kind: "proc-probe",
      output,
      hostStrings,
      readableForbidden: parsed.forbidden,
      visiblePids: parsed.visible,
      visiblePidCeiling: ADVERSARIAL_BOUNDS.visiblePidCeiling,
    };
  } finally {
    process.kill();
    await process.exited;
  }
}
