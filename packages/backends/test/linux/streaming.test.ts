import { expect, test } from "bun:test";

import { cleanup, harness, image, limits } from "./harness.js";

// Kills: streamed stdout and stderr are merged, reordered within a stream, or completion resolves before both streams end.
test("streams stdout and stderr independently before resolving completion", async () => {
  const state = await harness({ streamBytes: 8 });
  try {
    await state.backend.createUnit({ leaseId: "stream-order", kind: "terminal", limits, image });
    await state.backend.startUnit("stream-order");
    const stream = await state.backend.spawnInStream({
      leaseId: "stream-order",
      execId: "stream-order-exec",
      argv: ["stream-output"],
      cwd: ".",
      env: {},
      stdin: null,
      limits: { ...limits, outputMaxBytes: 16 },
      signal: new AbortController().signal,
    });
    const [stdout, stderr, result] = await Promise.all([
      new Response(stream.stdout).text(),
      new Response(stream.stderr).text(),
      stream.exited,
    ]);
    expect(stdout).toBe("x".repeat(8));
    expect(stderr).toBe("y".repeat(8));
    expect(result.rc).toBe(0);
    expect(result.outputLimitReached).toBe(true);
  } finally {
    await cleanup(state.root);
  }
});

// Kills: eager unbounded pipe draining or a combined output cap that leaves one stream open.
test("closes both streams at the combined output cap", async () => {
  const state = await harness({ streamBytes: 700_000 });
  try {
    await state.backend.createUnit({ leaseId: "stream-cap", kind: "terminal", limits, image });
    await state.backend.startUnit("stream-cap");
    const stream = await state.backend.spawnInStream({
      leaseId: "stream-cap",
      execId: "stream-cap-exec",
      argv: ["stream-output"],
      cwd: ".",
      env: {},
      stdin: null,
      limits: { ...limits, outputMaxBytes: 16 },
      signal: new AbortController().signal,
    });
    const [stdout, stderr, result] = await Promise.all([
      new Response(stream.stdout).text(),
      new Response(stream.stderr).text(),
      stream.exited,
    ]);
    expect(stdout.length + stderr.length).toBe(16);
    expect(result.outputLimitReached).toBe(true);
    expect(result.rc).toBe(0);
  } finally {
    await cleanup(state.root);
  }
});

// Kills: Podman pipes are eagerly drained instead of following reader demand.
test("keeps the producer blocked while a streamed reader applies backpressure", async () => {
  const state = await harness({ streamBytes: 1_200_000 });
  try {
    await state.backend.createUnit({ leaseId: "stream-pressure", kind: "terminal", limits, image });
    await state.backend.startUnit("stream-pressure");
    const stream = await state.backend.spawnInStream({
      leaseId: "stream-pressure",
      execId: "stream-pressure-exec",
      argv: ["stream-output"],
      cwd: ".",
      env: {},
      stdin: null,
      limits: { ...limits, timeoutS: 5, outputMaxBytes: 2_500_000 },
      signal: new AbortController().signal,
    });
    const reader = stream.stdout.getReader();
    const first = await reader.read();
    let progress = Number((await Bun.file(state.streamProgressLog).text()) || "0");
    let stableSince = Date.now();
    const deadline = stableSince + 1_000;
    while (Date.now() < deadline && progress === 0) {
      await new Promise<void>((resolve) => setTimeout(resolve, 10));
      progress = Number((await Bun.file(state.streamProgressLog).text()) || "0");
    }
    expect(progress).toBeGreaterThan(0);
    stableSince = Date.now();
    while (Date.now() < deadline && Date.now() - stableSince < 100) {
      await new Promise<void>((resolve) => setTimeout(resolve, 10));
      const current = Number((await Bun.file(state.streamProgressLog).text()) || "0");
      if (current !== progress) {
        progress = current;
        stableSince = Date.now();
      }
    }
    expect(Date.now() - stableSince).toBeGreaterThanOrEqual(100);
    expect(progress).toBeLessThan(700_000);
    const stdoutLength = (async (): Promise<number> => {
      let count = first.value?.byteLength ?? 0;
      for (;;) {
        const chunk = await reader.read();
        if (chunk.done) return count;
        count += chunk.value.byteLength;
      }
    })();
    const stderrLength = new Response(stream.stderr)
      .arrayBuffer()
      .then((value) => value.byteLength);
    const [stdout, stderr, result] = await Promise.all([stdoutLength, stderrLength, stream.exited]);
    expect(stdout).toBe(1_200_000);
    expect(stderr).toBe(1_200_000);
    expect(result.outputLimitReached).toBe(false);
  } finally {
    await cleanup(state.root);
  }
});

// Kills: streaming timeout skips invocation cleanup or reports timeout as a normal child rc.
test("enforces timeout while output is streamed", async () => {
  const state = await harness({ delaySeconds: 3 });
  try {
    await state.backend.createUnit({ leaseId: "stream-timeout", kind: "terminal", limits, image });
    await state.backend.startUnit("stream-timeout");
    const stream = await state.backend.spawnInStream({
      leaseId: "stream-timeout",
      execId: "stream-timeout-exec",
      argv: ["sleep-long"],
      cwd: ".",
      env: {},
      stdin: null,
      limits,
      signal: new AbortController().signal,
    });
    await Promise.all([
      new Response(stream.stdout).arrayBuffer(),
      new Response(stream.stderr).arrayBuffer(),
    ]);
    const result = await stream.exited;
    expect(result.timedOut).toBe(true);
    expect(result.rc).toBe(124);
    expect(await Bun.file(state.argvLog).text()).toContain("\ncell-reap\n");
  } finally {
    await cleanup(state.root);
  }
});
