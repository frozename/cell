import { expect, spyOn, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { streamPodmanProcess } from "../src/linux/process.js";

const MIB = 1024 * 1024;

// Kills: dropping output past the cap without event loop turns, which holds back the deadline and all other work.
test.each(["", " >&2"])(
  "output past the cap is dropped with event loop turns (yes%s)",
  async (redirect) => {
    const turns = spyOn(globalThis, "setImmediate");
    try {
      const result = streamPodmanProcess({
        argv: ["/bin/sh", "-c", `yes | head -c ${String(64 * MIB)}${redirect}`],
        env: { PATH: "/usr/bin:/bin" },
        outputMaxBytes: 1_000,
      });
      const [stdout, stderr, exit] = await Promise.all([
        new Response(result.stdout).bytes(),
        new Response(result.stderr).bytes(),
        result.exited,
      ]);
      expect(stdout.byteLength + stderr.byteLength).toBe(1_000);
      expect(exit).toMatchObject({ rc: 0, outputLimitReached: true, streamsClosedByBound: false });
      // One turn for each MiB; a read may carry the count past it before the turn is taken.
      expect(turns.mock.calls.length).toBeGreaterThanOrEqual(32);
    } finally {
      turns.mockRestore();
    }
  },
);

// Kills: reading on without event loop turns while the metrics tail, already finished, returns nothing.
test.each([
  { how: "exited", last: "exit 0", timeoutMs: 10_000, timedOut: false },
  { how: "timed out", last: "exec sleep 10", timeoutMs: 100, timedOut: true },
])(
  "stderr that starts once a command $how and its outputs closed is dropped with event loop turns",
  async ({ last, timeoutMs, timedOut }) => {
    const directory = await mkdtemp(join(tmpdir(), "cell-late-stderr-"));
    const closed = join(directory, "closed");
    const late = `while [ ! -e "$0" ]; do sleep 0.02; done; yes | head -c ${String(64 * MIB)} >&2`;
    let ended: Promise<void> | undefined;
    const turns = spyOn(globalThis, "setImmediate");
    try {
      const result = streamPodmanProcess({
        argv: ["/bin/sh", "-c", `(${late}) & ${last}`, closed],
        env: { PATH: "/usr/bin:/bin" },
        timeoutMs,
        trackOutputEnd: (end): void => {
          ended = end;
        },
      });
      const outputs = await Promise.all([
        new Response(result.stdout).bytes(),
        new Response(result.stderr).bytes(),
      ]);
      expect(outputs.map((bytes) => bytes.byteLength)).toEqual([0, 0]);
      turns.mockClear();
      await Bun.write(closed, "");
      expect(await result.exited).toMatchObject({ timedOut, streamsClosedByBound: true });
      await ended;
      // One turn for each MiB; a read may carry the count past it before the turn is taken.
      expect(turns.mock.calls.length).toBeGreaterThanOrEqual(32);
    } finally {
      turns.mockRestore();
      await rm(directory, { recursive: true, force: true });
    }
  },
);
