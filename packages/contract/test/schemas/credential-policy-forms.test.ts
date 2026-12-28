import * as contract from "@cell/contract";
import { expect, test } from "bun:test";

const encoder = new TextEncoder();
const begin = "-----BEGIN ";
const end = "PRIVATE" + " KEY-----";

/** Whether the content is clean, as text and as its UTF-8 bytes. */
function bothForms(text: string): readonly [asText: boolean, asBytes: boolean] {
  return [
    contract.hasNoCredentialContent(text),
    contract.hasNoCredentialContent(encoder.encode(text)),
  ];
}

const clean = [true, true] as const;
const refused = [false, false] as const;

const lengths = [0, 1, 16, 4096, 128 * 1024 - 1, 128 * 1024, 1024 * 1024, 4_000_000];

// Kills: a private-key rule that gives up on a long label in one form of the content, whether the
// label is one word or many, or that takes a broken label for a whole one there.
test.each(lengths)("text and bytes agree on a private-key label of %d characters", (length) => {
  const words = "A9 ".repeat(length / 3);
  const word = length === 0 ? "" : `${"A".repeat(length)} `;
  for (const label of [word, words]) {
    expect(bothForms(begin + label + end)).toEqual(refused);
    expect(bothForms(`é${begin}${label}${end}é`)).toEqual(refused);
    expect(bothForms(begin + label + end.slice(0, -1))).toEqual(clean);
    expect(bothForms(`${begin}${label} ${end}`)).toEqual(clean);
    expect(bothForms(`${begin} ${label}${end}`)).toEqual(clean);
    expect(bothForms(`${begin}${label}a ${end}`)).toEqual(clean);
    expect(bothForms(`${begin}${label}é ${end}`)).toEqual(clean);
    // A label that comes to nothing does not hide a key that follows it.
    expect(bothForms(`${begin}${label}\n${begin}RSA ${end}`)).toEqual(refused);
  }
  expect(bothForms(`${begin}${"A".repeat(length + 1)}${end}`)).toEqual(clean);
});

// Kills: a scan that passes over the start of one header while it reads another, or that reads the
// rest of the content again from each of them, which passes the time a test has.
test("text and bytes agree on many unfinished headers", () => {
  for (const header of [begin, `${begin}A `, `${begin}PRIVATE `, "-----BEGIN", "-"]) {
    const many = header.repeat(200_000);
    expect(bothForms(many)).toEqual(clean);
    expect(bothForms(`${many}${begin}RSA ${end}`)).toEqual(refused);
  }
});

// Kills: either form departing from the contract's own private-key expression for any short
// arrangement of the parts of a header.
test("text and bytes match the contract's private-key rule", () => {
  const rule = new RegExp(`${begin}(?:[A-Z0-9]+ )*${end}`);
  const parts = [begin, "A", " ", "PRIVATE" + " KEY", "-----", end, "-", "a"];
  let texts = [""];
  let hits = 0;
  for (let size = 1; size <= 5; size += 1) {
    texts = texts.flatMap((text) => parts.map((part) => text + part));
    for (const text of texts) {
      const expected = !rule.test(text);
      const [asText, asBytes] = bothForms(text);
      if (asText !== expected || asBytes !== expected) expect([text, asText, asBytes]).toEqual([]);
      hits += expected ? 0 : 1;
    }
  }
  expect(hits).toBeGreaterThan(1000);
});

// Nearly the longest request line, which no argument or environment value can exceed.
const longestLabel = 16 * 1024 * 1024 - 1024;

const execArgs = {
  execId: "invocation-a",
  argv: ["check"],
  cwd: ".",
  env: {},
  timeoutS: 1,
  outputMaxBytes: 1,
};

// Kills: a command schema that accepts a long private-key label in an argument or an environment
// value although the same bytes in a file are refused.
test.each([128 * 1024, 4_000_000, longestLabel])(
  "a command holding a private-key label of %d characters is refused",
  (length) => {
    const label = "A".repeat(length);
    for (const [value, accepted] of [
      [`${begin}${label} ${end}`, false],
      [`${begin}${label}  ${end}`, true],
    ] as const) {
      expect(contract.hasNoCredentialContent(encoder.encode(value))).toBe(accepted);
      for (const patch of [{ argv: ["check", value] }, { env: { LABEL: value } }])
        expect(contract.ExecArgsSchema.safeParse({ ...execArgs, ...patch }).success).toBe(accepted);
    }
  },
);
