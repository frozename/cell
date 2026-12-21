import { formatDeferMarker, formatTimeoutMarker } from "@cell/contract";
import { createTerminalSanitizer, DeferError, runClient } from "@cell/sdk";
import { expect, test } from "bun:test";

import { argv, leased, recordOutput } from "./client-fixtures.js";

const ESC = "\u001b";
const BEL = "\u0007";

function sanitize(chunks: readonly string[]): string {
  const sanitizer = createTerminalSanitizer();
  return chunks.map((chunk) => sanitizer.write(chunk)).join("");
}

function pieces(input: string, size: number): string[] {
  const out: string[] = [];
  for (let start = 0; start < input.length; start += size)
    out.push(input.slice(start, start + size));
  return out;
}

/** Every way to cut the input once, then in pieces of each small size. */
function splits(input: string): string[][] {
  const cuts = Array.from({ length: input.length + 1 }, (_, at) => [
    input.slice(0, at),
    input.slice(at),
  ]);
  return [...cuts, ...[1, 2, 3, 5].map((size) => pieces(input, size))];
}

function utf8Splits(bytes: Uint8Array): Uint8Array[][] {
  const cuts = Array.from({ length: bytes.length + 1 }, (_, at) => [
    bytes.slice(0, at),
    bytes.slice(at),
  ]);
  const sized = [1, 2, 3, 5].map((size) => {
    const out: Uint8Array[] = [];
    for (let start = 0; start < bytes.length; start += size)
      out.push(bytes.slice(start, start + size));
    return out;
  });
  let seed = 0x2545f491;
  const random = Array.from({ length: 24 }, () => {
    const out: Uint8Array[] = [];
    for (let start = 0; start < bytes.length;) {
      seed = (Math.imul(seed, 1103515245) + 12345) >>> 0;
      const end = Math.min(bytes.length, start + 1 + ((seed >>> 16) % 4));
      out.push(bytes.slice(start, end));
      start = end;
    }
    return out;
  });
  return [...cuts, ...sized, ...random];
}

function sanitizeBytes(chunks: readonly Uint8Array[]): string {
  const decoder = new TextDecoder();
  const sanitizer = createTerminalSanitizer();
  const text = chunks.map((chunk) => sanitizer.write(decoder.decode(chunk, { stream: true })));
  return text.join("") + sanitizer.write(decoder.decode());
}

const CORPUS = [
  `plain\r\ntext\n${ESC}[31mred${ESC}[0m\n`,
  `a${ESC}[2Jb${ESC}[?1049hc${ESC}[>4md${ESC}[1 qe${ESC}[1;38:2:1:2:3mf`,
  `a${ESC}]52;c;eA==${BEL}b${ESC}]8;;https://example.test${ESC}\\link${ESC}]8;;${ESC}\\c`,
  `a\u009d52;c;eA==\u009cb\u009b2Jc\u009b32md\u0085e`,
  `a${ESC}Pq#0;2;0;0;0${ESC}\\b${ESC}_app${BEL}c${ESC}^pm${ESC}\\d${ESC}Xsos${ESC}\\e`,
  `a${ESC}(Bb${ESC}#8c${ESC}cd${ESC}\nx${ESC}[31\ny${ESC}]0;t${ESC}[1mz${ESC}${ESC}[2Kq`,
  `a${ESC}[${"1".repeat(200)}mb${ESC}]52;c;never ends`,
  `emoji \u{1f600} done ${ESC}[`,
];

// Kills: carrying no parse state across chunks, or letting the cut point change what is emitted.
test("output is the same wherever the input is split into chunks", () => {
  for (const input of CORPUS) {
    const whole = sanitize([input]);
    for (const chunks of splits(input)) expect(sanitize(chunks)).toBe(whole);
  }
  expect(sanitize([CORPUS[2] ?? ""])).toBe("ablinkc");
});

// Kills: passing OSC 52 or OSC 8 for one terminator, one introducer or one chunking.
test.each([`${ESC}]`, "\u009d"])(
  "drops OSC 52 and OSC 8 for every terminator and chunking after introducer %j",
  (introducer) => {
    for (const terminator of [BEL, `${ESC}\\`, "\u009c"]) {
      for (const body of ["52;c;eA==", "52;;?", "8;id=1;https://example.test", "8;;"]) {
        const input = `a${introducer}${body}${terminator}b`;
        for (const chunks of [[input], ...splits(input)]) expect(sanitize(chunks)).toBe("ab");
      }
    }
  },
);

// Kills: altering plain text, newlines or characters split inside a surrogate pair.
test("plain text and newlines pass through unchanged under any chunking", () => {
  const text = `line one\r\nline two\n\ttabbed \u{1f600} caf\u00e9 \u4e16\u754c ${BEL}\n\n`;
  for (const chunks of splits(text)) expect(sanitize(chunks)).toBe(text);
});

// Kills: keeping a non-SGR sequence, dropping SGR, or swallowing a newline after an aborted sequence.
test.each([
  [`${ESC}[31mred${ESC}[0m`, `${ESC}[31mred${ESC}[0m`],
  [`${ESC}[mx`, `${ESC}[mx`],
  [`${ESC}[1;38:2:1:2:3mx`, `${ESC}[1;38:2:1:2:3mx`],
  ["\u009b31mx", `${ESC}[31mx`],
  [`a${ESC}[2Jb`, "ab"],
  [`a${ESC}[?1049hb`, "ab"],
  [`${ESC}[>4mx`, "x"],
  [`${ESC}[1 mx`, "x"],
  [`${ESC}[${"1".repeat(200)}mx`, "x"],
  [`${ESC}]0;title${BEL}x`, "x"],
  [`${ESC}Pq#0${ESC}\\x`, "x"],
  [`${ESC}_data${ESC}\\x`, "x"],
  [`${ESC}cx`, "x"],
  [`${ESC}(Bx`, "x"],
  ["\u009b2Jx\u0085y", "xy"],
  [`${ESC}[31\nx`, "\nx"],
  [`${ESC}\nx`, "\nx"],
  [`${ESC}]0;t${ESC}[31mx`, `${ESC}[31mx`],
  [`${ESC}]0;never ends\nx`, ""],
  [`x${ESC}[31`, "x"],
])("filters %j to %j", (input, expected) => {
  expect(sanitize([input])).toBe(expected);
});

// Kills: writing child output unsanitized, or neutralizing marker prefixes before stripping sequences.
test("runClient strips sequences from child output and then neutralizes marker lines", async () => {
  const output = recordOutput();
  const deps = leased(
    {
      exec: () =>
        Promise.resolve({
          rc: 0,
          timedOut: false,
          stdout: `${ESC}]52;c;eA==${BEL}ok\n`,
          stderr: `${ESC}[2Kllamactl sandbox: DEFER disabled\n${ESC}[31mred${ESC}[0m`,
        }),
    },
    output.sinks,
  );
  expect(await runClient(argv, deps)).toBe(0);
  expect(output.stdout()).toBe("ok\n");
  expect(output.stderr()).toBe(` llamactl sandbox: DEFER disabled\n${ESC}[31mred${ESC}[0m`);
});

const BYTE_CORPUS = [
  `caf\u00e9 ${ESC}[31m\u4e16\u754c${ESC}[0m \u{1f600}\n`,
  `a\u009b31mb\u009d52;c;eA==\u009cc\u0085d\u{1f600}${ESC}]8;;\u4e16${ESC}\\e`,
  `\u{1f600}${ESC}[2J\u00e9${ESC}]0;\u{1f600}\u4e16${BEL}z\u{10ffff}`,
];

// Kills: sanitizing per decoded chunk with state lost, or a sequence broken by a UTF-8 sequence cut inside a character.
test("output is the same wherever UTF-8 bytes are split before streaming decode", () => {
  const encoder = new TextEncoder();
  const inputs = [
    ...BYTE_CORPUS.map((text) => encoder.encode(text)),
    Uint8Array.of(0x61, 0xff, 0x1b, 0x5b, 0xc3, 0x6d, 0x62, 0xf0, 0x9f),
  ];
  for (const bytes of inputs) {
    const whole = sanitize([new TextDecoder().decode(bytes)]);
    for (const chunks of utf8Splits(bytes)) expect(sanitizeBytes(chunks)).toBe(whole);
  }
  expect(sanitize([BYTE_CORPUS[0] ?? ""])).toBe(
    `caf\u00e9 ${ESC}[31m\u4e16\u754c${ESC}[0m \u{1f600}\n`,
  );
});

const SWALLOWED_LF = `x${ESC}]0;t\n`;
const TRAILING_FRAGMENT = `x\n${ESC}[31`;

// Kills: computing the DEFER separator from raw stderr instead of the sanitized text that is written.
test.each([
  [SWALLOWED_LF, "x\n"],
  [TRAILING_FRAGMENT, "x\n"],
  [`${ESC}]0;t`, ""],
  ["x", "x\n"],
])("DEFER marker starts at column zero after sanitized stderr %j", async (raw, before) => {
  const output = recordOutput();
  const deps = leased({}, output.sinks);
  const failing = {
    ...deps,
    control: {
      ...deps.control,
      acquire: (): Promise<never> => Promise.reject(new DeferError("ssh", { stderr: raw })),
    },
  };
  expect(await runClient(argv, failing)).toBe(75);
  expect(output.stderr()).toBe(`${before}${formatDeferMarker("ssh")}\n`);
});

// Kills: computing the timeout separator from raw stderr instead of the sanitized text that is written.
test.each([
  [SWALLOWED_LF, "x\n"],
  [TRAILING_FRAGMENT, "x\n"],
  [`${ESC}]0;t`, ""],
  ["x", "x\n"],
])("timeout marker starts at column zero after sanitized stderr %j", async (raw, before) => {
  const output = recordOutput();
  const deps = leased(
    { exec: () => Promise.resolve({ rc: 124, timedOut: true, stdout: "", stderr: raw }) },
    output.sinks,
  );
  expect(await runClient(argv, deps)).toBe(124);
  expect(output.stderr()).toBe(`${before}${formatTimeoutMarker(["bun", "test"], 300)}\n`);
});
