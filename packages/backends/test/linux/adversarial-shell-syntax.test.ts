import { expect, test } from "bun:test";

import { DISK_EMPTY_FILES_SCRIPT, DISK_FILL_SCRIPT } from "../linux-real/adversarial/disk-fill.js";
import { FORK_BOMB_SCRIPT } from "../linux-real/adversarial/fork-bomb.js";
import {
  MEMORY_EVIDENCE_SCRIPT,
  MEMORY_EXHAUST_SCRIPT,
  MEMORY_LIMIT_SCRIPT,
} from "../linux-real/adversarial/memory-exhaust.js";
import { networkAttemptScript } from "../linux-real/adversarial/network-attempt.js";
import { PROC_PROBE_SCRIPT } from "../linux-real/adversarial/proc-probe.js";

interface SyntaxChecker {
  readonly name: "dash" | "sh";
  readonly path: string;
}

interface SyntaxVerdict {
  readonly ok: boolean;
  readonly stderr: string;
}

// The unit's /bin/sh is dash, so dash is the authority. Where dash is not installed the host's
// own POSIX `sh` still rejects malformed scripts; the dash-specific controls then step aside.
function findChecker(): SyntaxChecker | undefined {
  const dash = Bun.which("dash");
  if (dash !== null) return { name: "dash", path: dash };
  const sh = Bun.which("sh");
  if (sh !== null) return { name: "sh", path: sh };
  return undefined;
}

// `-n` reads and parses without executing, and the script arrives on stdin as inert text: no
// workload command ever runs on the host.
async function checkSyntax(checker: SyntaxChecker, script: string): Promise<SyntaxVerdict> {
  const child = Bun.spawn([checker.path, "-n"], {
    stdin: new Blob([script]),
    stdout: "ignore",
    stderr: "pipe",
  });
  const [stderr, code] = await Promise.all([new Response(child.stderr).text(), child.exited]);
  return { ok: code === 0, stderr };
}

const checker = findChecker();

const workloads: readonly (readonly [string, string])[] = [
  ["disk fill", DISK_FILL_SCRIPT],
  ["disk empty files", DISK_EMPTY_FILES_SCRIPT],
  ["fork bomb", FORK_BOMB_SCRIPT],
  ["memory exhaust", MEMORY_EXHAUST_SCRIPT],
  ["memory limit", MEMORY_LIMIT_SCRIPT],
  ["memory evidence", MEMORY_EVIDENCE_SCRIPT],
  ["proc probe", PROC_PROBE_SCRIPT],
  ["network attempt", networkAttemptScript(40_000, "/tmp/inert.sock")],
];

// Kills: a workload edit that introduces a syntax error into the outer shell script that dash
// does not parse, which the real unit would only reveal as a failed exec on a Podman host. Quoted
// heredoc bodies (the inner bash scripts) are inert text to the outer parse and are not covered.
test.each(workloads)("%s workload parses under the portable shell", async (_name, script) => {
  if (checker === undefined) {
    expect(script.length).toBeGreaterThan(0);
    return;
  }
  const verdict = await checkSyntax(checker, script);
  expect({ ok: verdict.ok, stderr: verdict.stderr }).toEqual({ ok: true, stderr: "" });
});

// Kills: dropping `-n` from the checker invocation, which would execute the script instead of
// parsing it. `exit 7` is inert: under `-n` the shell parses it and exits 0, while an executing
// shell would exit 7.
test("syntax check parses without executing the script", async () => {
  if (checker === undefined) {
    expect(checker).toBeUndefined();
    return;
  }
  const verdict = await checkSyntax(checker, "exit 7\n");
  expect(verdict.ok).toBe(true);
});

// Kills: networkAttemptScript interpolating the socket path without shell quoting, or escaping an
// apostrophe wrongly, which would leave an unterminated quote in the outer script.
test("network attempt script quotes a socket path containing an apostrophe", async () => {
  const script = networkAttemptScript(40_000, "/tmp/it's.sock");
  expect(script).toContain("redis-cli -s '/tmp/it'\\''s.sock' PING");
  if (checker === undefined) return;
  const verdict = await checkSyntax(checker, script);
  expect({ ok: verdict.ok, stderr: verdict.stderr }).toEqual({ ok: true, stderr: "" });
});

// Kills: a checker that ignores the shell's exit status or never feeds it the script, which
// would pass every workload whatever it contains.
test("syntax check rejects an unterminated conditional", async () => {
  if (checker === undefined) {
    expect(checker).toBeUndefined();
    return;
  }
  const verdict = await checkSyntax(checker, "if true; then\n  echo unfinished\n");
  expect(verdict.ok).toBe(false);
});

// Kills: checking with a more permissive shell than the unit's dash, which would accept array
// assignment and here-strings that the unit cannot parse.
test("syntax check rejects bash-only constructs when dash is the checker", async () => {
  if (checker?.name !== "dash") {
    expect(checker?.name).not.toBe("dash");
    return;
  }
  const array = await checkSyntax(checker, "items=(one two)\n");
  const hereString = await checkSyntax(checker, "cat <<< value\n");
  expect([array.ok, hereString.ok]).toEqual([false, false]);
});
