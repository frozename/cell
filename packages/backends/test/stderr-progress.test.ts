import { describe, expect, test } from "bun:test";

import {
  type CommandRequest,
  type CommandResult,
  runPodmanProcess,
  streamPodmanProcess,
} from "../src/linux/process.js";

const MARKER = "nonce";
// The bytes the metrics tail withholds until it knows whether they are the frame: its prefix, two
// counters of up to 20 digits, a separator and a newline.
const WINDOW = `\n${MARKER}:metrics:`.length + 20 * 2 + 2;
const CLOSED_MARKER = `${MARKER}:streams-closed`;
const CLOSED_WINDOW = WINDOW + `\n${CLOSED_MARKER}\n`.length;
const FRAME = `\\n${MARKER}:metrics:1230000:2048\\n`;
const LARGE = 1_048_576;
const DEADLINE_MS = 4_000;

function fill(byte: string, count: number): string {
  // Not every head accepts a count of zero.
  return count === 0 ? ":" : `head -c ${String(count)} /dev/zero | tr '\\000' ${byte}`;
}

function shell(
  script: string,
  options: Partial<CommandRequest> = {},
): Pick<CommandRequest, "argv" | "env" | "outputMaxBytes" | "timeoutMs"> {
  return {
    argv: ["/bin/sh", "-c", script],
    env: { PATH: "/usr/bin:/bin" },
    outputMaxBytes: 4 * LARGE,
    timeoutMs: DEADLINE_MS,
    ...options,
  };
}

function text(bytes: Uint8Array): string {
  return new TextDecoder().decode(bytes);
}

function expectComplete(result: CommandResult, stderr: string): void {
  const { code, timedOut, outputLimitReached } = result;
  expect({ code, timedOut, outputLimitReached }).toEqual({
    code: 0,
    timedOut: false,
    outputLimitReached: false,
  });
  expect(result.stderr.byteLength).toBe(stderr.length);
  expect(text(result.stderr) === stderr).toBe(true);
}

describe.each([
  ["no marker", WINDOW, {}],
  ["a metrics marker", WINDOW, { metricsMarker: MARKER }],
  [
    "a metrics and a closed marker",
    CLOSED_WINDOW,
    { metricsMarker: MARKER, streamsClosedMarker: CLOSED_MARKER },
  ],
] as const)("stderr with %s", (_label, window, markers) => {
  // Kills: ending a pull whose read was withheld as a possible metrics frame, which leaves the rest
  // of stderr unread and the command blocked on a full pipe.
  test.each([1, window - 1, window, window + 1])(
    "delivers a first write of %d bytes and the large write after it",
    async (first) => {
      const result = await runPodmanProcess(
        shell(`(${fill("a", first)}; sleep 0.1; ${fill("b", LARGE)}) >&2`, markers),
      );
      expectComplete(result, "a".repeat(first) + "b".repeat(LARGE));
    },
  );

  // Kills: allowing a pull only a fixed number of further reads after one that delivered nothing.
  test("delivers trickled writes and the large write after them", async () => {
    const result = await runPodmanProcess(
      shell(
        `(i=0; while [ $i -lt 30 ]; do printf abc; sleep 0.01; i=$((i+1)); done; ${fill("d", LARGE)}) >&2`,
        markers,
      ),
    );
    expectComplete(result, "abc".repeat(30) + "d".repeat(LARGE));
  });

  // Kills: waiting for a delivery that an empty or fully withheld stream never makes.
  test.each([0, 1, window])("ends a stream of only %d bytes", async (count) => {
    const result = await runPodmanProcess(shell(`(${fill("a", count)}) >&2`, markers));
    expectComplete(result, "a".repeat(count));
  });

  // Kills: ending a stdout pull before the large write that follows a small one.
  test("delivers a small and then a large write to stdout", async () => {
    const result = await runPodmanProcess(
      shell(`printf a; sleep 0.1; ${fill("b", LARGE)}`, markers),
    );
    expectComplete(result, "");
    expect(text(result.stdout) === `a${"b".repeat(LARGE)}`).toBe(true);
  });
});

// Kills: dropping or emitting the withheld tail when one pull reads more than once.
test("parses and removes the metrics frame after a short and a large write", async () => {
  const result = await runPodmanProcess(
    shell(`(printf a; sleep 0.1; ${fill("b", LARGE)}; printf '${FRAME}') >&2`, {
      metricsMarker: MARKER,
    }),
  );
  expectComplete(result, `a${"b".repeat(LARGE)}`);
  expect(result).toMatchObject({ cpuS: 1.23, peakRssKiB: 2 });
});

// Kills: letting the repeated read pass the output limit, or stop draining once it is reached.
test("holds a short and then a large write to the output limit", async () => {
  const result = await runPodmanProcess(
    shell(`(printf a; sleep 0.1; ${fill("b", LARGE)}; printf '${FRAME}') >&2`, {
      metricsMarker: MARKER,
      outputMaxBytes: 32,
    }),
  );
  expect(text(result.stderr)).toBe(`a${"b".repeat(31)}`);
  expect(result).toMatchObject({ code: 0, timedOut: false, outputLimitReached: true, cpuS: 1.23 });
});

// Kills: reading on after a delivery, which would empty the pipe before the consumer asks for more.
test("stops reading stderr once a chunk waits for the consumer", async () => {
  const size = 8 * LARGE;
  const stream = streamPodmanProcess(
    shell(`(printf a; sleep 0.1; ${fill("b", size)}) >&2`, {
      metricsMarker: MARKER,
      outputMaxBytes: 2 * size,
      timeoutMs: 20_000,
    }),
  );
  const stdout = new Response(stream.stdout).arrayBuffer();
  const early = await Promise.race([
    stream.exited.then(() => "exited"),
    Bun.sleep(1_000).then(() => "blocked"),
  ]);
  expect(early).toBe("blocked");
  const stderr = await new Response(stream.stderr).arrayBuffer();
  await stdout;
  expect(stderr.byteLength).toBe(size + 1);
  expect(await stream.exited).toMatchObject({ rc: 0, timedOut: false });
}, 30_000);

// Kills: a pull that keeps waiting for a delivery holding the streams open after a cancel.
test("a cancel ends both streams while a withheld read waits for more", async () => {
  const stream = streamPodmanProcess(
    shell("printf a >&2; sleep 1; printf b >&2", { metricsMarker: MARKER }),
  );
  await Bun.sleep(200);
  await stream.stderr.cancel();
  const stdout = await Promise.race([
    new Response(stream.stdout).arrayBuffer().then(() => "closed"),
    Bun.sleep(500).then(() => "open"),
  ]);
  expect(stdout).toBe("closed");
  expect(await stream.exited).toMatchObject({ rc: 0, timedOut: false });
});

// Kills: a waiting pull keeping the withheld bytes from being delivered at the drain bound.
test("delivers withheld stderr when a descendant holds the pipe open", async () => {
  const started = Date.now();
  const result = await runPodmanProcess(
    shell("printf a >&2; sleep 3 & exit 0", { metricsMarker: MARKER }),
  );
  expect(text(result.stderr)).toBe("a");
  expect(result).toMatchObject({ code: 0, timedOut: false, streamsClosedByBound: true });
  expect(Date.now() - started).toBeLessThan(2_500);
});
