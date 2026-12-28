import { runStructuredExec } from "@cell/executor";
import { expect, spyOn, test } from "bun:test";

import { ReplyPipe } from "../src/data-plane/result.js";
import { ChildStderr } from "../src/data-plane/stderr.js";
import { encode, execArgs } from "./data-plane-fixtures.js";

const MARKERS = ["\\", "@@SANDBOX-", "sandbox-exec: "];
const PIECES = [
  ...MARKERS,
  "\n",
  "\n",
  "\n\n",
  "@",
  "@@SANDBOX",
  "s",
  "sandbox-exec:",
  "\r",
  "\0",
  "\u00E9",
  "text",
  // Longer than the part of a line that is looked at byte by byte.
  "long".repeat(20),
];

/** A repeatable source of numbers below `limit`. */
function numbers(seed: number): (limit: number) => number {
  let state = seed;
  return (limit) => {
    state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
    return Math.floor((state / 2 ** 32) * limit);
  };
}

function escapedLine(retained: string, whole: string): string {
  return MARKERS.some((marker) => whole.startsWith(marker)) ? `\\${retained}` : retained;
}

/** The wire bytes stated line by line: a retained line is escaped when its whole form is a marker. */
function expectedWire(text: string, cap: number): string {
  let wire = "";
  let offset = 0;
  for (const line of text.split(/(?<=\n)/u)) {
    const retained = line.slice(0, Math.max(cap - offset, 0));
    if (retained !== "") wire += escapedLine(retained, line);
    offset += line.length;
  }
  return wire === "" || wire.endsWith("\n") ? wire : `${wire}\n`;
}

// Latin-1 keeps one character per byte, so that the model above can cut anywhere.
function latin1(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("latin1");
}

/** Passes `text` on in the chunks `size` picks, capped as an exec caps it. */
function wireOf(text: string, cap: number, size: () => number): string {
  const written: string[] = [];
  const stderr = new ChildStderr((bytes) => {
    written.push(latin1(bytes));
    // The sink owns what it is given.
    bytes.fill(0);
  });
  for (let offset = 0; offset < text.length;) {
    const end = Math.min(text.length, offset + size());
    const chunk = Uint8Array.from(Buffer.from(text.slice(offset, end), "latin1"));
    const kept = Math.min(Math.max(cap - offset, 0), chunk.length);
    if (kept < chunk.length) stderr.push(chunk.slice(0, kept), chunk.slice(kept));
    else stderr.push(chunk);
    offset = end;
  }
  stderr.finish();
  return written.join("");
}

// Kills: a missing, doubled or misplaced escape, or a lost or reordered byte, wherever the output is split or capped.
test("the wire bytes depend only on the output and the cap, not on how it was split", () => {
  const below = numbers(7);
  for (let round = 0; round < 20_000; round++) {
    const text = Array.from({ length: 1 + below(12) }, () => PIECES[below(PIECES.length)]).join("");
    const cap = below(3) === 0 ? below(text.length + 1) : text.length;
    const wire = wireOf(text, cap, () => below(below(3) === 0 ? text.length : 4));
    const expected = expectedWire(text, cap);
    // Asserting on every round would only slow the loop down.
    if (wire !== expected) expect({ text, cap, wire }).toEqual({ text, cap, wire: expected });
  }
  expect(expectedWire("\\a\nb", 3)).toBe("\\\\a\n");
});

// Kills: one write per line, or per escape, of a chunk.
test.each([
  { name: "empty lines", line: "\n", wire: "\n" },
  { name: "escaped lines", line: "\\\n", wire: "\\\\\n" },
  { name: "marker lines", line: "@@SANDBOX-\n", wire: "\\@@SANDBOX-\n" },
])("a chunk of $name reaches the sink in one write", ({ line, wire }) => {
  const written: Uint8Array[] = [];
  const stderr = new ChildStderr((bytes) => {
    written.push(bytes);
  });
  stderr.push(encode(line.repeat(10_000)));
  expect(written.length).toBe(1);
  expect(latin1(Buffer.concat(written)) === wire.repeat(10_000)).toBe(true);
});

// Kills: walking long lines byte by byte, or one native search for each short line.
test.each([
  { name: "long lines", line: `${"x".repeat(79)}\n`, least: 1_000, most: 1_000 },
  { name: "one unfinished line", line: "x".repeat(80), least: 1, most: 1 },
  { name: "short lines", line: "short\n", least: 0, most: 0 },
  { name: "empty lines", line: "\n", least: 0, most: 0 },
  // The search that follows a long line may meet a short one.
  { name: "mixed lines", line: `${"x".repeat(79)}\na\nb\n`, least: 1_000, most: 2_000 },
])("a chunk of $name is searched once for each long line", ({ line, least, most }) => {
  const written: string[] = [];
  const stderr = new ChildStderr((bytes) => {
    written.push(latin1(bytes));
  });
  const chunk = encode(line.repeat(1_000));
  const searches = spyOn(chunk, "indexOf");
  stderr.push(chunk);
  expect(searches.mock.calls.length).toBeGreaterThanOrEqual(least);
  expect(searches.mock.calls.length).toBeLessThanOrEqual(most);
  expect(written.join("") === line.repeat(1_000)).toBe(true);
});

// Kills: copying a chunk that needs no escape.
test("a chunk without an escape is passed on as it is", () => {
  const written: Uint8Array[] = [];
  const stderr = new ChildStderr((bytes) => {
    written.push(bytes);
  });
  const chunk = encode("one\ntwo\n\nthree");
  stderr.push(chunk);
  expect(written).toHaveLength(1);
  expect(written[0]?.buffer).toBe(chunk.buffer);
});

type Run = { readonly output: ReplyPipe; readonly signal?: AbortSignal; readonly cap: number };

async function run(script: string, { output, signal, cap }: Run): Promise<boolean> {
  const child = Bun.spawn(["/bin/sh", "-c", script], { stdout: "pipe", stderr: "pipe" });
  const { stdout, stderr } = child;
  const exited = child.exited.then((rc) => ({ rc, cpuS: 0, peakRssKiB: 0 }));
  const stop = async (): Promise<void> => {
    child.kill();
    await child.exited;
  };
  const result = await runStructuredExec({
    ...output.stream,
    signal: signal ?? new AbortController().signal,
    args: { ...execArgs, argv: ["tool"], stdin: null, outputMaxBytes: cap },
    kind: "check",
    limits: { memGiB: 1, cpuPct: 100, pids: 10, timeoutS: 30, outputMaxBytes: cap },
    allowedEnv: new Set(Object.keys(execArgs.env)),
    isCredentialValue: () => false,
    unit: {
      spawn: () => Promise.resolve({ stdout, stderr, exited }),
      kill: stop,
      cleanup: () => Promise.resolve(),
    },
  });
  return result.ok;
}

// Kills: sink calls that follow the lines of a real child's stderr, or forwarding it without event loop turns for other work.
test("a child that writes only newlines costs few writes and leaves the event loop running", async () => {
  const size = 4 * 1024 * 1024;
  let writes = 0;
  let received = 0;
  let onlyNewlines = true;
  let turns = 0;
  const output = new ReplyPipe({
    stdout: (): undefined => undefined,
    stderr: (bytes): void => {
      writes += 1;
      received += bytes.length;
      onlyNewlines &&= bytes.every((byte) => byte === 10);
    },
  });
  const ticks = setInterval(() => {
    if (received > 0 && received < size) turns += 1;
  }, 1);
  try {
    const script = String.raw`head -c ${String(size)} /dev/zero | tr '\000' '\n' >&2`;
    expect(await run(script, { output, cap: 2 * size })).toBe(true);
  } finally {
    clearInterval(ticks);
  }
  expect({ received, onlyNewlines }).toEqual({ received: size, onlyNewlines: true });
  expect(writes).toBeLessThan(5_000);
  expect(turns).toBeGreaterThan(0);
});

// Kills: a flood of lines on either channel keeping a cancellation waiting, or output reaching a sink after the exec has ended.
test.each(["", " >&2"])("a flood of empty lines can be cancelled (yes%s)", async (redirect) => {
  const cancel = new AbortController();
  let received = 0;
  const sink = (bytes: Uint8Array): void => {
    received += bytes.length;
    if (received === bytes.length) setTimeout(cancel.abort.bind(cancel), 20);
  };
  const output = new ReplyPipe({ stdout: sink, stderr: sink });
  const ended = await run(`exec yes ''${redirect}`, {
    output,
    signal: cancel.signal,
    cap: Number.MAX_SAFE_INTEGER,
  });
  expect(ended).toBe(false);
  const atEnd = received;
  await Bun.sleep(20);
  expect(atEnd).toBeGreaterThan(0);
  expect(received).toBe(atEnd);
});
