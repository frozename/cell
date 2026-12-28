const unit = (code: number): string => `\\u${code.toString(16).padStart(4, "0")}`;

/** Spells the same text in another way, or in the same one. */
export function spelled(text: string, random: (below: number) => number): string {
  let out = "";
  for (const char of text) {
    const plain = JSON.stringify(char).slice(1, -1);
    const units = Array.from({ length: char.length }, (_, index) => unit(char.charCodeAt(index)));
    const escapes = units.map((escape) => (random(2) === 0 ? escape : escape.toUpperCase()));
    out += random(3) === 0 ? escapes.join("").replaceAll("\\U", "\\u") : plain;
  }
  return out;
}

/** Texts that serve as names and as values. */
export const texts = [
  ...["", "a", "b", "ab", '"', "\\", "\\u0061", "/", "\n", "\t", "\b\f\r", "\0", "u0061"],
  ...["é", "e\u0301", "€", "\u07ff", "\u0800", "\uffff", "😀", "\ud83d", "\ude00", "\ude00\ud83d"],
  ...["\ud83d😀", "\ufffd", "\ud800", "{,[", "}", "]", ":", "__proto__", "constructor", "\x7f"],
  ...["10", "9", "-1", "\u{10ffff}", "\ue000", "\0unknown"],
];

const plains = [
  ...["0", "-0", "10", "-1.5e3", "1E+2", "0.10", "2e-7", "1e999", "12345678901234567890"],
  ...["true", "false", "null"],
];

/** Takes its strings from a few texts, so that names meet often. */
export function randomJson(
  random: (below: number) => number,
  few: readonly string[],
  depth: number,
): string {
  const space = (): string => " \n\t\r".charAt(random(12));
  const text = (): string => `"${spelled(few[random(few.length)] ?? "", random)}"`;
  const kind = depth === 4 ? 3 : random(depth === 0 ? 2 : 5);
  if (kind === 0) return plains[random(plains.length)] ?? "0";
  if (kind === 1) return text();
  const items = Array.from({ length: random(4) }, () => {
    const value = `${space()}${randomJson(random, few, depth - 1)}${space()}`;
    return kind === 2 ? value : `${space()}${text()}${space()}:${value}`;
  });
  return kind === 2 ? `[${items.join(",")}]` : `{${items.join(",") || space()}}`;
}

const pieces: readonly (readonly number[])[] = [
  ...Array.from('{}[]:,"\\/ 0123-+.eEuabtfn', (char) => [char.charCodeAt(0)]),
  ...[[0], [0x1f], [0x7f], [0x80], [0xbf], [0xc0, 0x80], [0xc1], [0xc2], [0xe0, 0x9f, 0xbf]],
  ...[[0xe0, 0xa0, 0x80], [0xed, 0x9f, 0xbf], [0xed, 0xa0, 0x80], [0xef, 0xbb, 0xbf], [0xff]],
  ...[
    [0xf0, 0x8f, 0xbf, 0xbf],
    [0xf0, 0x90, 0x80, 0x80],
    [0xf4, 0x8f, 0xbf, 0xbf],
    [0xe2, 0x82],
  ],
  ...[
    [0xf4, 0x90, 0x80, 0x80],
    [0xf5, 0x80, 0x80, 0x80],
    [0xc3, 0xa9],
    [0xf0, 0x9f, 0x98],
  ],
];

/** Cuts the bytes short, or takes some out and puts others in, at one place. */
export function damaged(json: Uint8Array, random: (below: number) => number): Uint8Array {
  const at = random(json.length + 1);
  if (random(4) === 0) return json.slice(0, at);
  const piece = pieces[random(pieces.length)] ?? [];
  return Uint8Array.from([...json.subarray(0, at), ...piece, ...json.subarray(at + random(3))]);
}
