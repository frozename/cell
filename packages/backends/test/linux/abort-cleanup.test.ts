import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";

import { argumentLogged, cleanup, harness, image, rejectionReason } from "./harness.js";

// The backend deadline runs the same cleanup an abort does, so these tests keep it far beyond
// the fake's delay: only the abort signal can stop the exec early.
// The delay must outlast the launch poll's five-second bound plus cleanup, so a slow observation
// cannot let an exec that ignored the signal finish inside the asserted window.
const fakeDelaySeconds = 8;
// Setup, the five-second launch poll, and the abort-and-await cleanup that runs even when the poll
// fails: a missing launch record must surface as its own error, not as the runner's default timeout.
const testTimeoutMs = 30_000;
const abortLimits = { memGiB: 4, cpuPct: 200, pids: 64, timeoutS: 30, outputMaxBytes: 16 };

function ignore(): undefined {
  return undefined;
}

/**
 * Aborts `abort` once the fake Podman has recorded the launched exec: a fixed timer can fire before
 * the invocation starts, and Bun.spawn then rejects with an AbortError. Whichever of the poll and
 * the execution loses is settled before returning, and a failure aborts the execution and waits for
 * it, so nothing outlives the caller's teardown.
 */
async function abortOnceLaunched(
  argvLog: string,
  abort: AbortController,
  execution: Promise<unknown>,
): Promise<void> {
  const stopPolling = new AbortController();
  const settled = execution.then(
    (): "settled" => "settled",
    (): "settled" => "settled",
  );
  const launched = argumentLogged(argvLog, "sleep-long", stopPolling.signal).then(
    (): "launched" => "launched",
  );
  try {
    if ((await Promise.race([launched, settled])) === "settled")
      throw new Error("the execution settled before the fake Podman recorded its launch");
  } catch (error) {
    abort.abort();
    await settled;
    throw error;
  } finally {
    stopPolling.abort();
    await launched.then(ignore, ignore);
  }
  abort.abort();
}

// Kills: the abort signal is not passed to the subprocess, so the exec runs to completion and only
// the afterExit cleanup (or the backend deadline) stops it; or an abort kills earlier terminal
// work or omits ancestry checks for detached invocation descendants.
test(
  "stops only the aborted invocation for terminal units",
  async () => {
    const state = await harness({ delaySeconds: fakeDelaySeconds, runCleanupScript: true });
    try {
      await state.backend.createUnit({
        leaseId: "unit-abort",
        kind: "terminal",
        limits: abortLimits,
        image,
      });
      await state.backend.startUnit("unit-abort");
      const abort = new AbortController();
      const execution = state.backend.execUnit({
        leaseId: "unit-abort",
        execId: "abort-inv",
        argv: ["sleep-long"],
        cwd: ".",
        env: {},
        stdin: null,
        limits: abortLimits,
        signal: abort.signal,
      });
      await abortOnceLaunched(state.argvLog, abort, execution);
      const result = await execution;
      // The fake prints after its delay: output means the exec ran to completion, not that it was aborted.
      expect(result.timedOut).toBe(false);
      expect(result.stdout.byteLength).toBe(0);
      const argv = (await readFile(state.argvLog, "utf8")).trimEnd().split("\n");
      expect(argv).toContain("cell-reap");
      expect(argv).toContain(`cell-exec-${createHash("sha256").update("abort-inv").digest("hex")}`);
      expect(argv.some((argument) => argument.includes('members=""'))).toBe(true);
      expect(argv.some((argument) => argument.includes("parent=$2"))).toBe(true);
      expect(argv.some((argument) => argument.endsWith("exit 0"))).toBe(true);
      expect(argv).not.toContain("stop");
    } finally {
      await cleanup(state.root);
    }
  },
  testTimeoutMs,
);

// Kills: the abort signal is not passed to the subprocess, so the retirement only follows once the
// exec exits by itself; or cleanup exit 127 is treated as an ordinary Podman failure instead of
// retiring the slot.
test(
  "retires a terminal slot when Podman cleanup tooling is missing",
  async () => {
    const state = await harness({ cleanupToolMissing: true, delaySeconds: fakeDelaySeconds });
    try {
      await state.backend.createUnit({
        leaseId: "unit-retire",
        kind: "terminal",
        limits: abortLimits,
        image,
      });
      await state.backend.startUnit("unit-retire");
      const abort = new AbortController();
      // Started before the exec so the fake's sleep always begins inside the measured window: an exec
      // that ignored the signal cannot finish earlier than the delay, however late the poll observes it.
      const startedAt = Date.now();
      const execution = state.backend.execUnit({
        leaseId: "unit-retire",
        execId: "retire-inv",
        argv: ["sleep-long"],
        cwd: ".",
        env: {},
        stdin: null,
        limits: abortLimits,
        signal: abort.signal,
      });
      await abortOnceLaunched(state.argvLog, abort, execution);
      expect(await rejectionReason(execution)).toContain("slot must be retired");
      // An exec that ignored the signal would retire the slot only after its full delay.
      expect(Date.now() - startedAt).toBeLessThan(fakeDelaySeconds * 1000);
    } finally {
      await cleanup(state.root);
    }
  },
  testTimeoutMs,
);
