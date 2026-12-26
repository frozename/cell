import { expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { kill } from "node:process";

import { EXEC_WRAPPER } from "../src/linux/exec-wrapper.js";
import { MetricsTail } from "../src/linux/metrics.js";
import {
  runCommandWithExitProof,
  runPodmanProcess,
  streamPodmanProcess,
} from "../src/linux/process.js";

// Kills: metrics extraction decodes and re-encodes arbitrary stderr bytes.
test("preserves binary stderr when removing metrics", async () => {
  const result = await runPodmanProcess({
    argv: ["/bin/sh", "-c", "printf '\\377\\000\\376\\nnonce:metrics:1230000:2048\\n' >&2"],
    env: {},
    metricsMarker: "nonce",
  });
  expect([...result.stderr]).toEqual([255, 0, 254]);
  expect(result.cpuS).toBe(1.23);
  expect(result.peakRssKiB).toBe(2);
});

// Kills: a second empty finalisation overwrites metrics after stderr reaches EOF.
test("retains metrics with quiet stderr and large stdout", async () => {
  const result = streamPodmanProcess({
    argv: [
      "/bin/sh",
      "-c",
      "printf '\\nnonce:metrics:1230000:2048\\n' >&2; head -c 200000 /dev/zero",
    ],
    env: {},
    metricsMarker: "nonce",
    outputMaxBytes: 300000,
  });
  const [, , exit] = await Promise.all([
    new Response(result.stdout).arrayBuffer(),
    new Response(result.stderr).arrayBuffer(),
    result.exited,
  ]);
  expect(exit.cpuS).toBe(1.23);
  expect(exit.peakRssKiB).toBe(2);
});

// Kills: stderr beyond the output cap prevents the final metrics marker from being parsed.
test("finds buffered metrics after stderr exceeds the cap", async () => {
  const result = await runPodmanProcess({
    argv: [
      "/bin/sh",
      "-c",
      "head -c 10000 /dev/zero >&2; printf '\\nnonce:metrics:1230000:2048\\n' >&2",
    ],
    env: {},
    metricsMarker: "nonce",
    outputMaxBytes: 32,
  });
  expect(result.stderr.byteLength).toBe(32);
  expect(result.cpuS).toBe(1.23);
  expect(result.peakRssKiB).toBe(2);
});

// Kills: the post-exit pipe deadline closes output while the consumer is slow.
test("preserves output for a slow consumer after the child exits", async () => {
  const result = streamPodmanProcess({
    argv: [
      "/bin/sh",
      "-c",
      "i=0; while [ $i -lt 8 ]; do head -c 4096 /dev/zero; sleep 0.02; i=$((i+1)); done",
    ],
    env: {},
    outputMaxBytes: 100000,
  });
  await new Promise<void>((resolve) => setTimeout(resolve, 700));
  const [output, exit] = await Promise.all([
    new Response(result.stdout).arrayBuffer(),
    result.exited,
  ]);
  expect(output.byteLength).toBe(32768);
  expect(exit.outputLimitReached).toBe(false);
});

// Kills: a repeated EOF finalisation clears metrics already parsed from the tail.
test("finalizes metrics only once", () => {
  const tail = new MetricsTail("nonce");
  tail.push(new TextEncoder().encode("\nnonce:metrics:1230000:2048\n"));
  tail.finish();
  tail.finish();
  expect(tail.cpuS).toBe(1.23);
  expect(tail.peakRssKiB).toBe(2);
});

// Kills: bytes pushed after finalisation are buffered and re-emitted as user stderr.
test("ignores output pushed after finalisation", () => {
  const tail = new MetricsTail("nonce");
  tail.finish();
  expect(tail.push(new Uint8Array(4096).fill(120)).byteLength).toBe(0);
  expect(tail.finish().byteLength).toBe(0);
});

// Kills: a fixed tail window exposes part of a maximum-length metrics frame near the cap.
test("strips a maximum-length metrics frame at the output cap", async () => {
  const marker = "m".repeat(128);
  const result = await runPodmanProcess({
    argv: ["/bin/sh", "-c", `printf '1234567890\\n${marker}:metrics:1230000:2048\\n' >&2`],
    env: {},
    metricsMarker: marker,
    outputMaxBytes: 10,
  });
  expect(new TextDecoder().decode(result.stderr)).toBe("1234567890");
  expect(result.cpuS).toBe(1.23);
  // The user bytes are exactly the cap; the stripped frame is not user output.
  expect(result.outputLimitReached).toBe(false);
});

// Kills: valid large cgroup counters leave the metrics frame in user stderr.
test("strips a full-width metrics frame", async () => {
  const marker = "m".repeat(128);
  const result = await runPodmanProcess({
    argv: [
      "/bin/sh",
      "-c",
      `printf 'ok\\n${marker}:metrics:9223372036854775807:18446744073709551615\\n' >&2`,
    ],
    env: {},
    metricsMarker: marker,
  });
  expect(new TextDecoder().decode(result.stderr)).toBe("ok");
  expect(result.cpuS).toBeGreaterThan(0);
  expect(result.peakRssKiB).toBeGreaterThan(0);
});

// Kills: a trailing cpu.stat field resets the measured usage to zero instead of reporting a delta.
test("measures CPU usage around the primary command", async () => {
  const root = await mkdtemp(join(tmpdir(), "cell-cpu-stat-"));
  const cpu = join(root, "cpu.stat");
  try {
    await writeFile(cpu, "usage_usec 1000000\nlast 1\n");
    const wrapper = EXEC_WRAPPER.replaceAll("/sys/fs/cgroup/cpu.stat", cpu).replaceAll(
      "/sys/fs/cgroup/memory.peak",
      join(root, "missing"),
    );
    const result = await runPodmanProcess({
      argv: [
        "/bin/sh",
        "-c",
        wrapper,
        "cell-exec",
        "nonce",
        "",
        "/bin/sh",
        "-c",
        "printf 'usage_usec 5000000\\nlast 1\\n' > \"$1\"",
        "child",
        cpu,
      ],
      env: { PATH: "/usr/bin:/bin" },
      metricsMarker: "nonce",
    });
    expect(result.code).toBe(0);
    expect(result.cpuS).toBe(4);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

// Kills: a bare `exec 4<>` on an unopenable memory.peak ends dash before the primary runs.
test("runs the primary under dash when memory.peak cannot be opened", async () => {
  const root = await mkdtemp(join(tmpdir(), "cell-peak-dash-"));
  try {
    const wrapper = EXEC_WRAPPER.replaceAll(
      "/sys/fs/cgroup/memory.peak",
      join(root, "absent-dir", "memory.peak"),
    );
    const result = await runPodmanProcess({
      argv: [
        "/bin/dash",
        "-c",
        wrapper,
        "cell-exec",
        "nonce",
        "",
        "/bin/sh",
        "-c",
        "echo ran; exit 3",
      ],
      env: { PATH: "/usr/bin:/bin" },
      metricsMarker: "nonce",
      timeoutMs: 3000,
    });
    expect(result.timedOut).toBe(false);
    expect(result.code).toBe(3);
    expect(new TextDecoder().decode(result.stdout)).toBe("ran\n");
    expect(result.stderr.byteLength).toBe(0);
    expect(result.peakRssKiB).toBe(0);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

// These mirror the relay poll bound in exec-wrapper.ts: at most RELAY_POLL_MAX_TICKS
// ticks of RELAY_POLL_TICK_S seconds each, so a clean exit must finish well under
// RELAY_GRACE_S of wrapper sleep. The test counts the sleeps through a PATH shim
// instead of timing them, so runner speed cannot flake the bound.
const RELAY_POLL_MAX_TICKS = 20;
const RELAY_POLL_TICK_S = 0.01;
const RELAY_GRACE_S = RELAY_POLL_MAX_TICKS * RELAY_POLL_TICK_S;

// Kills: a fixed post-exit sleep pays the full relay grace even when the relays already exited.
test("returns promptly after a clean exit without waiting out the relay grace", async () => {
  const root = await mkdtemp(join(tmpdir(), "cell-grace-"));
  try {
    const wrapper = EXEC_WRAPPER.replaceAll(
      "/sys/fs/cgroup/cpu.stat",
      join(root, "cpu.stat"),
    ).replaceAll("/sys/fs/cgroup/memory.peak", join(root, "memory.peak"));
    const sleepLog = join(root, "sleep.log");
    const realSleep = Bun.which("sleep", { PATH: "/usr/bin:/bin" });
    if (realSleep === null) throw new Error("sleep not found on the test PATH");
    const shimDir = join(root, "bin");
    await mkdir(shimDir);
    const shimPath = join(shimDir, "sleep");
    await writeFile(
      shimPath,
      `#!/bin/sh\nprintf '%s\\n' "$*" >> '${sleepLog}'\nexec '${realSleep}' "$@"\n`,
    );
    await chmod(shimPath, 0o755);
    for (const shell of ["/bin/sh", "/bin/dash"]) {
      await writeFile(sleepLog, "");
      const result = await runPodmanProcess({
        argv: [shell, "-c", wrapper, "cell-exec", "nonce", "", "/bin/sh", "-c", "echo hi"],
        env: { PATH: `${shimDir}:/usr/bin:/bin` },
        metricsMarker: "nonce",
        streamsClosedMarker: "nonce:streams-closed",
        timeoutMs: 3000,
      });
      expect(result.code).toBe(0);
      expect(new TextDecoder().decode(result.stdout)).toBe("hi\n");
      expect(new TextDecoder().decode(result.stderr)).not.toContain("streams-closed");
      const sleepSeconds = (await readFile(sleepLog, "utf8"))
        .split("\n")
        .filter((line) => line.length > 0)
        .map((line) => Number(line));
      expect(sleepSeconds.length).toBeLessThan(RELAY_POLL_MAX_TICKS);
      expect(sleepSeconds.reduce((total, seconds) => total + seconds, 0)).toBeLessThan(
        RELAY_GRACE_S,
      );
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

// The descendant holds the relay FIFO for this long; the wrapper's relay bound counts
// iterations, so its wall time scales with process-spawn latency on the runner. The
// test therefore asserts the bound fires before the descendant's hold ends, not under
// a fixed wall-clock margin.
const DESCENDANT_HOLD_S = 10;
const DESCENDANT_HOLD_MS = DESCENDANT_HOLD_S * 1000;
// The process timeout can never stand in for the relay bound being proven.
const PROCESS_TIMEOUT_ALLOWANCE_MS = 5_000;

// Kills: a descendant holding a relay FIFO open ends the drain before the relay bound.
test(
  "still bounds and marks streams held open by a descendant",
  async () => {
    const root = await mkdtemp(join(tmpdir(), "cell-grace-bound-"));
    try {
      const wrapper = EXEC_WRAPPER.replaceAll(
        "/sys/fs/cgroup/cpu.stat",
        join(root, "cpu.stat"),
      ).replaceAll("/sys/fs/cgroup/memory.peak", join(root, "memory.peak"));
      for (const shell of ["/bin/sh", "/bin/dash"]) {
        const startedAt = performance.now();
        const result = await runPodmanProcess({
          argv: [
            shell,
            "-c",
            wrapper,
            "cell-exec",
            "nonce",
            "",
            "/bin/sh",
            "-c",
            `(sleep ${String(DESCENDANT_HOLD_S)}) & echo hi`,
          ],
          env: { PATH: "/usr/bin:/bin" },
          metricsMarker: "nonce",
          streamsClosedMarker: "nonce:streams-closed",
          timeoutMs: DESCENDANT_HOLD_MS + PROCESS_TIMEOUT_ALLOWANCE_MS,
        });
        const elapsed = performance.now() - startedAt;
        expect(elapsed).toBeLessThan(DESCENDANT_HOLD_MS);
        expect(result.streamsClosedByBound).toBe(true);
        expect(result.code).toBe(0);
        expect(new TextDecoder().decode(result.stdout)).toBe("hi\n");
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
  2 * (DESCENDANT_HOLD_MS + PROCESS_TIMEOUT_ALLOWANCE_MS),
);

// Kills: memory peak is read without resetting and retaining the cgroup file descriptor.
test("resets memory peak on the descriptor used to read the invocation peak", () => {
  const open = EXEC_WRAPPER.indexOf("exec 4<>");
  const reset = EXEC_WRAPPER.indexOf("printf 0 >&4");
  const primary = EXEC_WRAPPER.indexOf('"$@" <&3');
  const read = EXEC_WRAPPER.indexOf("read -r peak_bytes <&4");
  expect(open).toBeGreaterThanOrEqual(0);
  expect(reset).toBeGreaterThan(open);
  expect(primary).toBeGreaterThan(reset);
  expect(read).toBeGreaterThan(primary);
});

// Kills: stopping a client that ignores SIGTERM leaves it running, so its exit and cleanup never happen.
test("escalates to SIGKILL for a client that ignores SIGTERM without delaying the timeout", async () => {
  let exit: Promise<number> | undefined;
  let exited = false;
  const started = Date.now();
  const result = await runPodmanProcess({
    argv: ["/bin/sh", "-c", 'trap "" TERM; while :; do :; done'],
    env: {},
    escalateKill: true,
    timeoutMs: 100,
    trackExit: (tracked): void => {
      exit = tracked;
    },
    onExit: (): void => {
      exited = true;
    },
  });
  expect(result.timedOut).toBe(true);
  expect(Date.now() - started).toBeLessThan(900);
  expect(exited).toBe(false);
  const settled = await Promise.race([
    exit?.then(() => true),
    new Promise<boolean>((resolve) =>
      setTimeout(() => {
        resolve(false);
      }, 3_000),
    ),
  ]);
  expect(settled).toBe(true);
  await new Promise<void>((resolve) => setTimeout(resolve, 20));
  expect(exited).toBe(true);
});

// Kills: waiting without a bound, after the deadline, for input that a client ignoring SIGTERM
// never reads, whether the input is bytes or a stream that stays open.
test.each(["bytes", "stream"] as const)(
  "settles after the deadline while a client leaves its %s input unread",
  async (kind) => {
    // More than any pipe buffers, so the write cannot finish while nothing reads it.
    const bytes = new Uint8Array(4 * 1_048_576);
    const started = Date.now();
    let exited = false;
    const { exited: settled } = streamPodmanProcess({
      argv: ["/bin/sh", "-c", "trap '' TERM; exec /bin/sleep 4"],
      env: {},
      stdin:
        kind === "bytes"
          ? bytes
          : new ReadableStream<Uint8Array>({
              start(controller): void {
                controller.enqueue(bytes);
              },
            }),
      timeoutMs: 100,
      onExit: (): void => {
        exited = true;
      },
    });
    expect(await settled).toMatchObject({ rc: 124, timedOut: true });
    expect(exited).toBe(false);
    expect(Date.now() - started).toBeLessThan(3_000);
  },
);

// Kills: an abort signal stops only with SIGTERM and never escalates.
test("escalates to SIGKILL after an abort signal", async () => {
  const controller = new AbortController();
  let exit: Promise<number> | undefined;
  const running = runPodmanProcess({
    argv: ["/bin/sh", "-c", 'trap "" TERM; while :; do :; done'],
    env: {},
    escalateKill: true,
    signal: controller.signal,
    trackExit: (tracked): void => {
      exit = tracked;
    },
  });
  setTimeout(() => {
    controller.abort();
  }, 100);
  const result = await running;
  expect(result.code).not.toBe(0);
  const settled = await Promise.race([
    exit?.then(() => true),
    new Promise<boolean>((resolve) =>
      setTimeout(() => {
        resolve(false);
      }, 3_000),
    ),
  ]);
  expect(settled).toBe(true);
});

// Kills: a cleanup that cannot be proven leaves the consumer's streams open and the readers running.
test("settles both consumer streams when cleanup demands slot retirement", async () => {
  const result = streamPodmanProcess({
    argv: ["/bin/sh", "-c", "sleep 2 & echo out; echo err >&2"],
    env: {},
    afterExit: (): Promise<void> => Promise.reject(new Error("cleanup unproven")),
  });
  const exitedFailure = result.exited.then(
    () => undefined,
    (error: unknown) => error,
  );
  const settle = async (stream: ReadableStream<Uint8Array>): Promise<string> => {
    const outcome = await Promise.race([
      new Response(stream).arrayBuffer().then(
        () => "closed",
        () => "errored",
      ),
      new Promise<string>((resolve) => {
        setTimeout(() => {
          resolve("hung");
        }, 1_000);
      }),
    ]);
    return outcome;
  };
  const outcomes = await Promise.all([settle(result.stdout), settle(result.stderr)]);
  expect(outcomes).not.toContain("hung");
  const failure = await exitedFailure;
  expect(failure).toBeInstanceOf(Error);
  expect(failure instanceof Error ? failure.message : "").toContain("slot must be retired");
  expect(failure instanceof Error ? failure.message : "").toContain("cleanup unproven");
});

// Kills: output of exactly outputMaxBytes is reported as over the limit.
test("flags the output limit only when a byte beyond the cap arrives", async () => {
  const run = (bytes: number): ReturnType<typeof runPodmanProcess> =>
    runPodmanProcess({
      argv: ["/bin/sh", "-c", `head -c ${String(bytes)} /dev/zero`],
      env: {},
      outputMaxBytes: 16,
    });
  const exact = await run(16);
  expect(exact.stdout.byteLength).toBe(16);
  expect(exact.outputLimitReached).toBe(false);
  const over = await run(17);
  expect(over.stdout.byteLength).toBe(16);
  expect(over.outputLimitReached).toBe(true);
});

// Kills: escalating a management client before it can finish its termination handler.
test("lets a management client finish its termination handler", async () => {
  let exit: Promise<number> | undefined;
  const result = await runPodmanProcess({
    argv: ["/bin/sh", "-c", "trap '/bin/sleep 1.2; exit 23' TERM; while :; do :; done"],
    env: {},
    timeoutMs: 100,
    trackExit: (tracked): void => {
      exit = tracked;
    },
  });
  expect(result.timedOut).toBe(true);
  expect(await exit).toBe(23);
});

// Kills: launching a subprocess before checking a request that is already aborted.
test("rejects an already-aborted request without launching a child", async () => {
  let launched = false;
  const failure = await runPodmanProcess({
    argv: ["/bin/sh", "-c", "exit 0"],
    env: {},
    signal: AbortSignal.abort(),
    trackExit: (): void => {
      launched = true;
    },
  }).catch((error: unknown) => error);
  expect(launched).toBe(false);
  expect(failure).toMatchObject({ name: "AbortError" });
});

// Kills: cancelling one output stream leaves the other open and still reading the client.
test("cancelling one output stream closes the other", async () => {
  const result = streamPodmanProcess({
    argv: ["/bin/sh", "-c", "echo err >&2; sleep 2"],
    env: {},
  });
  await result.stdout.cancel();
  const stderr = await Promise.race([
    new Response(result.stderr).arrayBuffer().then(() => "closed"),
    Bun.sleep(1_000).then(() => "open"),
  ]);
  expect(stderr).toBe("closed");
  await result.exited.catch(() => undefined);
});

async function exitedWithin(pid: number, ms: number): Promise<boolean> {
  const deadline = Date.now() + ms;
  for (;;) {
    try {
      kill(pid, 0);
    } catch {
      return true;
    }
    if (Date.now() >= deadline) return false;
    await Bun.sleep(50);
  }
}

async function stopIfRunning(pid: number | undefined): Promise<void> {
  if (pid === undefined || (await exitedWithin(pid, 0))) return;
  kill(pid, "SIGKILL");
}

// Kills: a cleanup that cannot be proven leaving the client's output pipes open, so a descendant
// that keeps writing blocks on a full pipe instead of seeing it closed.
test("an unproven cleanup closes the client's output pipes", async () => {
  const dir = await mkdtemp(join(tmpdir(), "cell-unproven-cleanup-"));
  const pidFile = join(dir, "writer.pid");
  let writer: number | undefined;
  try {
    const result = streamPodmanProcess({
      argv: ["/bin/sh", "-c", '(while echo x; do :; done) & echo $! > "$0"', pidFile],
      env: {},
      afterExit: (): Promise<void> => Promise.reject(new Error("cleanup unproven")),
    });
    expect(await result.exited.catch((error: unknown) => error)).toBeInstanceOf(Error);
    writer = Number(await readFile(pidFile, "utf8"));
    expect(await exitedWithin(writer, 5_000)).toBe(true);
  } finally {
    await stopIfRunning(writer);
    await rm(dir, { recursive: true, force: true });
  }
});

// Kills: an exit-proven command that keeps the client's exit from the caller's own tracker.
test("an exit-proven command still reports its client to the caller", async () => {
  const tracked: number[] = [];
  const result = await runCommandWithExitProof(runPodmanProcess, {
    argv: ["/bin/sh", "-c", "exit 0"],
    env: {},
    trackExit: (_exit, pid): void => {
      tracked.push(pid);
    },
  });
  expect(result).toMatchObject({ code: 0, exitProven: true });
  expect(tracked).toHaveLength(1);
  expect(tracked[0]).toBeGreaterThan(0);
});

// Kills: holding a cleanup to the default budget instead of the caller's shorter one, after the
// client exits or at the host drain bound.
test.each([
  ["after the client exits", "exit 0", "afterExit"],
  ["at the host drain bound", "sleep 2 & exit 0", "onHostDrainBound"],
] as const)("a cleanup %s is held to the caller's budget", async (_label, script, hook) => {
  const result = streamPodmanProcess({
    argv: ["/bin/sh", "-c", script],
    env: {},
    cleanupBudgetMs: 100,
    [hook]: (): Promise<void> => Bun.sleep(1_500),
  });
  const outcome = await result.exited.then(
    () => "resolved",
    (error: unknown) => (error instanceof Error ? error.message : String(error)),
  );
  expect(outcome).toContain("cleanup could not be proven: cleanup deadline expired");
});
