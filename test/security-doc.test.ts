import { expect, test } from "bun:test";
import { join } from "node:path";

import { ROOT } from "./repo.js";

type QuotedTitle = { readonly title: string; readonly file: string };

/** Every double-quoted text outside code, with the target of the last link before it in its paragraph. */
function quotedTitles(markdown: string): QuotedTitle[] {
  return markdown
    .replaceAll(/```[\s\S]*?```/g, "")
    .replaceAll(/`[^`\n]*`/g, "")
    .split("\n")
    .flatMap((paragraph) => {
      let file = "";
      return [...paragraph.matchAll(/\]\(([^)\s]+)\)|"([^"]+)"/g)].flatMap((match) => {
        file = match[1] ?? file;
        return match[2] === undefined ? [] : [{ title: match[2], file }];
      });
    });
}

/** The string literals passed as a title directly before a test's function. */
function testTitles(source: string): string[] {
  return [...source.matchAll(/^(?:test\(|.*\]\)\(| {2})\s*"([^"\n]+)",\s+(?:async )?\(/gm)].map(
    (match) => match[1] ?? "",
  );
}

// Kills: pairing a title with a link other than the last one before it, or reading code as a title.
test("quoted titles are read with the link before them", () => {
  const markdown = [
    'The [a](a.ts) and the [b tests](b.test.ts) ("one", and "two %j") and [c](c.test.ts) `"code"`.',
    'No link ("three").',
    '```bash\necho "four"\n```',
  ].join("\n");
  expect(quotedTitles(markdown)).toEqual([
    { title: "one", file: "b.test.ts" },
    { title: "two %j", file: "b.test.ts" },
    { title: "three", file: "" },
  ]);
});

// Kills: missing the title of a parameterised test, or taking another string for a title.
test("test titles are read from plain and parameterised tests", () => {
  const source = [
    'test("plain", () => {',
    '  expect("text").toBe("other");',
    'test("with a callback", async () => {',
    'test.each([["row", 1]])("inline %s", (row) => {',
    "test.each([",
    '  ["row", 1],',
    '])("rows %s", async (row) => {',
    "test.each(rows)(",
    '  "wrapped %s",',
    "  async (row) => {",
  ].join("\n");
  expect(testTitles(source)).toEqual([
    "plain",
    "with a callback",
    "inline %s",
    "rows %s",
    "wrapped %s",
  ]);
});

// Kills: renaming or removing a test that SECURITY.md cites, or citing one that never existed.
test("every test title SECURITY.md quotes is the title of a test in the file it links", async () => {
  const cited = quotedTitles(await Bun.file(join(ROOT, "SECURITY.md")).text());
  expect(cited.length).toBeGreaterThan(0);
  for (const { title, file } of cited) {
    expect({ title, linksTest: file.endsWith(".test.ts") }).toEqual({ title, linksTest: true });
    const titles = testTitles(await Bun.file(join(ROOT, file)).text());
    expect({ title, file, exists: titles.includes(title) }).toEqual({ title, file, exists: true });
  }
});
