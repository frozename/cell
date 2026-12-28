import type { ExecRequest } from "@cell/contract";

import { neutralizeChildLine } from "@cell/contract";
import { createTerminalSanitizer, isNodeTimeout, runClient } from "@cell/sdk";
import { expect, test } from "bun:test";
import { join } from "node:path";
import { execPath } from "node:process";

import { execReply } from "../src/client-ssh-reply.js";
import { argv, leased, recordOutput } from "./client-fixtures.js";
import { randomTexts } from "./random-text.js";

const trailer = "@@SANDBOX-RC 0 0 0 0@@\n";
const limit = "@@SANDBOX-OUTPUT-LIMIT@@\n";
const timeout = "sandbox-exec: bun timed out after 5s\n";
const request = { args: { argv: ["bun", "test"], timeoutS: 5 } } as unknown as ExecRequest;

const linePieces = [
  "\n",
  "\n",
  "\r",
  "\u2028",
  "\u2029",
  "\\",
  "\\",
  " ",
  "x",
  "\u{1f600}",
  "@@SANDBOX-",
  "sandbox-exec: ",
  "testhost-run: ",
  "testhost-exec: ",
  "llamactl sandbox: ",
  limit,
  timeout,
];
const sequencePieces = [
  ...Array.from(
    "\u001b\u001b\u001b[[]PX^_\\m;:09?( cABz\n\r\u0007\u0018\u001a\u0085\u009b\u009b\u009c\u009d\u0090",
  ),
  "\u001b[",
  "\u001b[1;31m",
  "1".repeat(127),
  "\ud800",
  "\udc00",
  "\u4e16",
  "\u00e9",
  "plain text ".repeat(30),
];

const shift = 0xe000;

/**
 * The policy of the sanitizer as one pattern: the kept SGR sequences, then everything dropped.
 * Control characters are moved to a private-use range first, so that the pattern can name them.
 */
function expectedText(text: string): string {
  return text
    .replaceAll(/\p{Cc}/gu, (char) => String.fromCharCode(char.charCodeAt(0) + shift))
    .replaceAll(
      /(?:\ue01b\[|\ue09b)([0-;]{0,128})m|(?:\ue01b\[|\ue09b)[ -?]*[@-~]?|(?:\ue01b[\]PX^_]|[\ue090\ue098\ue09d-\ue09f])[^\ue007\ue018\ue01a\ue01b\ue09c]*(?:[\ue007\ue018\ue01a\ue09c]|\ue01b\\)?|\ue01b[ -/]*[0-~]?|[\ue080-\ue09f]/g,
      (_, parameters: string | undefined) =>
        parameters === undefined ? "" : `\u001b[${parameters}m`,
    )
    .replaceAll(/[\ue000-\ue0ff]/g, (char) => String.fromCharCode(char.charCodeAt(0) - shift));
}

function eachLine(text: string, edit: (line: string) => string): string {
  return text.split("\n").map(edit).join("\n");
}

// Kills: losing, reordering or changing a character where runs are copied, flushed or sliced.
test("the sanitizer applies its policy to random sequences", () => {
  for (const text of [
    ...randomTexts(sequencePieces, 5000, 40),
    ...randomTexts(sequencePieces, 20, 20_000),
  ])
    expect(createTerminalSanitizer().write(text) === expectedText(text), JSON.stringify(text)).toBe(
      true,
    );
});

// Kills: neutralizing at a position that is not column 0, missing one that is, or changing any other character.
test("runClient neutralizes each line of random text and changes nothing else", async () => {
  for (const text of randomTexts(linePieces, 1000, 30)) {
    const output = recordOutput();
    const deps = leased(
      { exec: () => Promise.resolve({ rc: 0, timedOut: false, stdout: text, stderr: text }) },
      output.sinks,
    );
    expect(await runClient(argv, deps)).toBe(0);
    const expected = eachLine(text, neutralizeChildLine);
    expect({ stdout: output.stdout(), stderr: output.stderr() }).toEqual({
      stdout: expected,
      stderr: expected,
    });
  }
});

// Kills: decoding an escape away from column 0, decoding one twice, or losing a line next to the protocol lines.
test("execReply returns the child's own bytes for random text the node escaped", () => {
  for (const text of randomTexts(linePieces, 2000, 30)) {
    const child = text === "" || text.endsWith("\n") ? text : `${text}\n`;
    const escaped = eachLine(child, (line) =>
      /^(?:\\|@@SANDBOX-|sandbox-exec: )/.test(line) ? `\\${line}` : line,
    );
    for (const [rc, protocol] of [
      [0, trailer],
      [0, limit + trailer],
      [124, timeout + trailer.replace(" 0 ", " 124 ")],
      [124, limit + timeout + trailer.replace(" 0 ", " 124 ")],
    ] as const) {
      const stderr = new TextEncoder().encode(escaped + protocol);
      const reply = execReply({ rc, stdout: new Uint8Array(), stderr, sent: true }, request);
      expect(reply).toEqual({ rc, timedOut: rc === 124, stdout: "", stderr: child });
    }
  }
});

/** The framing rules of sandbox-v1 section 4.4 over a list of the lines before a valid trailer. */
function expectedTiming(text: string): string {
  const lines = text.split("\n").slice(0, -1);
  const timeouts = lines.filter((line) => line.startsWith("sandbox-exec: ")).length;
  const protocol = lines.filter((line) => line.startsWith("@@SANDBOX-"));
  const place = lines.indexOf(limit.trimEnd());
  const ordered =
    protocol.length === 0 ||
    (protocol.length === 1 && place !== -1 && place === lines.length - timeouts - 1);
  if (!ordered) return "invalid protocol line ordering";
  if (timeouts === 0) return "not-timeout";
  return timeouts === 1 && lines.at(-1) === timeout.trimEnd()
    ? "timeout"
    : "invalid timeout marker";
}

// Kills: accepting a repeated, misplaced or unknown protocol line, or rejecting valid framing.
test("the timeout check applies the framing rules to random protocol lines", () => {
  const seen = new Set<string>();
  const pieces = [limit, timeout, timeout, "x\n", "\n", "@@SANDBOX-OTHER@@\n", "\\@@SANDBOX-\n"];
  for (const text of [...randomTexts(pieces, 3000, 5), ...randomTexts(linePieces, 2000, 12)]) {
    const before = text === "" || text.endsWith("\n") ? text : `${text}\n`;
    const result = isNodeTimeout(124, before + trailer.replace(" 0 ", " 124 "), ["bun", "test"], 5);
    const expected = expectedTiming(before);
    seen.add(expected);
    expect({ before, result: "reason" in result ? result.reason : result.kind }).toEqual({
      before,
      result: expected,
    });
  }
  expect(seen.size).toBe(4);
});

async function peakRatio(unit: string, ending: string): Promise<{ rc: number; ratio: number }> {
  const child = Bun.spawn(
    [
      execPath,
      join(import.meta.dir, "output-memory-child.ts"),
      JSON.stringify(unit),
      String(16 * 1024 * 1024),
      JSON.stringify(ending),
    ],
    // Collection on the main thread only, so that the peak does not follow the load on the machine.
    { env: { BUN_JSC_useConcurrentGC: "0" }, stdout: "pipe", stderr: "inherit" },
  );
  const report: unknown = JSON.parse(await new Response(child.stdout).text());
  expect(await child.exited).toBe(0);
  expect(report).toEqual({ rc: expect.any(Number) as number, ratio: expect.any(Number) as number });
  return report as { rc: number; ratio: number };
}

const shapes = [
  ["plain text", "0123456789abcde"],
  ["empty lines", "\n"],
  ["short lines", "ab\n"],
  ["short sequences", "\u001b[m"],
  ["8-bit sequences", "\u009bm"],
  ["sequences and lines", "\u001b[1m\n"],
  ["dropped sequences", "\u001b[2J"],
  ["escaped lines", "\\\\\n"],
  ["marker lines", "testhost-run: \n"],
  ["escaped marker lines", "\\sandbox-exec: \n"],
] as const;

const mostGrowth = 9;

// The four steps hold the reply, its text, the sanitized text, the neutralized text and the copies
// made while building each. For 16 MiB of these shapes that measured 1.3 to 6.9 times the output,
// most of it for the escaped marker lines. The ratio is higher for a small output, where what the
// runtime itself allocates weighs more (up to 17 for 1 MiB), so the limit holds for this size only.
// Kills: a list of lines or sequences, or an object for each character, in any step from the reply to the sinks.
test.each(shapes)("the client holds a small multiple of an output of %s", async (_, unit) => {
  const completed = await peakRatio(unit, `\n${trailer}`);
  expect(completed.rc).toBe(0);
  expect(completed.ratio).toBeLessThan(mostGrowth);
  const refused = await peakRatio(unit, "\n@@SANDBOX-ERR reject Rejected@@\n");
  expect(refused.rc).toBe(75);
  expect(refused.ratio).toBeLessThan(mostGrowth);
});
