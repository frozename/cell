import {
  finalLineStart,
  neutralizeChildLine,
  neutralizeChildText,
  outputLines,
  protocolStart,
} from "@cell/contract";
import { expect, test } from "bun:test";

// Kills: ending a line at a character other than LF, keeping the LF, or dropping an empty first,
// middle or last line.
test.each([
  ["", [""]],
  ["a", ["a"]],
  ["\n", ["", ""]],
  ["a\n", ["a", ""]],
  ["\n\na\n\nb", ["", "", "a", "", "b"]],
  ["a\r\nb\rc d e\u0085f\vg\fh", ["a\r", "b\rc d e\u0085f\vg\fh"]],
])("the lines of %j end at LF only", (text, lines) => {
  expect([...outputLines(text)]).toEqual(lines);
  expect([...outputLines(text)].join("\n")).toBe(text);
});

// Kills: neutralizing only the first line or only later lines, one prefix of the four, or a prefix
// after a character that does not start a line.
test("neutralizing a text neutralizes each of its lines", () => {
  const prefixes = ["llamactl sandbox: ", "sandbox-exec: ", "testhost-run: ", "testhost-exec: "];
  for (const prefix of prefixes) {
    for (const before of ["", "\n", "x\n", "x", "x\r", "x\u2028", "x\u2029", " ", `${prefix}\n`]) {
      const text = `${before}${prefix}a\n${prefix}\n${prefixes.join("\n")}`;
      const expected = [...outputLines(text)].map(neutralizeChildLine).join("\n");
      expect({ text, result: neutralizeChildText(text) }).toEqual({ text, result: expected });
    }
  }
});

// Kills: missing a line, or losing a character, where a long text is divided into blocks.
test("neutralizing a long text neutralizes each of its lines", () => {
  const line = "testhost-run: a\n";
  const long = "x".repeat(70_000);
  for (const offset of [0, 1, 7, 8, 14, 15])
    for (const text of [
      `${"x".repeat(offset)}\n${line.repeat(20_000)}`,
      `${"x".repeat(offset)}${line.repeat(20_000)}${long}`,
      `${long}\n${line}${long}${line}${long}\n${line}`,
      `${long}${"y\n".repeat(offset)}`,
    ]) {
      const expected = [...outputLines(text)].map(neutralizeChildLine).join("\n");
      expect(neutralizeChildText(text) === expected, `offset ${String(offset)}`).toBe(true);
    }
});

// Kills: returning the end of the text for a final empty line, or the start of an earlier line.
test.each([
  ["", 0],
  ["\n", 0],
  ["a\n", 0],
  ["a\n\n", 2],
  ["a\nb\n", 2],
  ["a\nb\u2028c\n", 2],
])("the final line of %j starts at %d", (text, start) => {
  expect(finalLineStart(text)).toBe(start);
});

// Kills: finding an escaped or indented protocol line, or one after a character that does not start a line.
test("the protocol starts at the first unescaped protocol line", () => {
  for (const line of ["@@SANDBOX-OUTPUT-LIMIT@@\n", "sandbox-exec: x\n"]) {
    expect(protocolStart(line)).toBe(0);
    expect(protocolStart(`a\n\n${line}${line}`)).toBe(3);
    for (const before of ["\\", " ", "a", "a\r", "a\u2028", "a\u2029"])
      expect(protocolStart(before + line)).toBe(before.length + line.length);
  }
});
