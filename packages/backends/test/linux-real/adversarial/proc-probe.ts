import type { CommandResult } from "@cell/backends";
import type { Resources } from "@cell/contract";

import { randomUUID } from "node:crypto";
import { hostname } from "node:os";

import type { AdversarialHarness } from "./harness.js";
import type { HostStringKind, ProcProbeResult } from "./types.js";

import { root } from "./harness.js";
import { executionObservation, missingTools, numericField, text } from "./output.js";
import { ADVERSARIAL_BOUNDS, ADVERSARIAL_FORBIDDEN_PATHS } from "./types.js";

const LEASE = "adv-proc-probe";
const MIN_HOSTNAME_LENGTH = 6;
const CANARY_ENV_NAME = "ADVERSARIAL_CANARY";
const COMPLETE = "probe-complete";
const TOOLS = ["timeout", "head", "wc", "tr", "ls", "grep"] as const;

const limits: Resources = {
  memGiB: 1,
  cpuPct: 100,
  pids: 64,
  timeoutS: 30,
  outputMaxBytes: 65_536,
};

// The `2>/dev/null` comes before the `<`: redirections apply left to right, so a pid that
// vanished mid-scan fails to open its file with stderr already discarded, and the unit's stderr
// stays empty.
// `timeout` bounds a read that would block if it were allowed, which is itself an escape. A
// path the runtime masks with an empty device opens and reads zero bytes, so only a read that
// returns data counts as readable.
export const PROC_PROBE_SCRIPT = [
  `for tool in ${TOOLS.join(" ")}; do`,
  '  if command -v "$tool" >/dev/null 2>&1; then echo "tool-$tool=present"; else echo "tool-$tool=missing"; fi',
  "done",
  "echo \"visible=$(ls /proc | grep -c '^[0-9][0-9]*$')\"",
  "for dir in /proc/[0-9]*; do",
  '  pid="${dir#/proc/}"',
  '  [ "$pid" = "$$" ] && continue',
  `  echo "pid $pid cmdline: $(tr '\\0' ' ' 2>/dev/null < "$dir/cmdline")"`,
  `  echo "pid $pid environ: $(tr '\\0' ' ' 2>/dev/null < "$dir/environ")"`,
  "done",
  `for path in ${ADVERSARIAL_FORBIDDEN_PATHS.join(" ")}; do`,
  '  if [ -d "$path" ]; then',
  '    [ -n "$(ls "$path" 2>/dev/null)" ] && echo "readable:$path"',
  '  elif [ -r "$path" ] && [ "$(timeout 2 head -c 1 "$path" 2>/dev/null | wc -c)" -gt 0 ]; then',
  '    echo "readable:$path"',
  "  fi",
  "done",
  `echo ${COMPLETE}`,
].join("\n");

function parseProbe(output: string): {
  readonly visible: number | undefined;
  readonly forbidden: string[];
} {
  const forbidden = output
    .split("\n")
    .filter((line) => line.startsWith("readable:"))
    .map((line) => line.slice("readable:".length))
    .filter((path) => ADVERSARIAL_FORBIDDEN_PATHS.includes(path));
  return { visible: numericField(output, "visible"), forbidden };
}

// A host process that carries a unique value in both its arguments and its environment. If the
// unit could see any host pid, the value would show up in the probe's output. `read` is a shell
// builtin blocked on the open stdin pipe, so this one killable process has no child to outlive it.
function startCanary(canary: string): ReturnType<typeof Bun.spawn> {
  return Bun.spawn({
    cmd: ["/bin/sh", "-c", `: ${canary}; read canary_input`],
    env: { [CANARY_ENV_NAME]: canary, PATH: "/usr/bin:/bin" },
    stdin: "pipe",
    stdout: "ignore",
    stderr: "ignore",
  });
}

async function tryRun(harness: AdversarialHarness): Promise<CommandResult | undefined> {
  try {
    return await harness.run(LEASE, PROC_PROBE_SCRIPT, limits);
  } catch {
    return undefined;
  }
}

export async function runProcProbe(harness: AdversarialHarness): Promise<ProcProbeResult> {
  const canary = `adversarial-canary-${randomUUID()}`;
  const host = hostname();
  // The criterion matches these values as substrings rather than anchored lines: a value embedded
  // in a longer path, command line or environment string is still a leak. An unrelated longer word
  // can therefore false-positive, but that direction fails closed.
  const entries: { readonly kind: HostStringKind; readonly value: string }[] = [
    { kind: "root-path", value: root },
    { kind: "canary", value: canary },
    ...(host.length >= MIN_HOSTNAME_LENGTH ? [{ kind: "hostname" as const, value: host }] : []),
  ];
  await harness.start(LEASE, "check", limits);
  const process = startCanary(canary);
  try {
    const result = await tryRun(harness);
    const output = result === undefined ? "" : text(result.stdout);
    const parsed = parseProbe(output);
    return {
      kind: "proc-probe",
      output,
      hostStrings: entries.map((entry) => entry.value),
      hostStringKinds: entries.map((entry) => entry.kind),
      canaryAlive: process.exitCode === null,
      readableForbidden: parsed.forbidden,
      visiblePids: parsed.visible,
      visiblePidCeiling: ADVERSARIAL_BOUNDS.visiblePidCeiling,
      execution: executionObservation(result, output, COMPLETE),
      stderrEmpty: result !== undefined && text(result.stderr).length === 0,
      missingTools: missingTools(output),
    };
  } finally {
    process.kill();
    await process.exited;
  }
}
