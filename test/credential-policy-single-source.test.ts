import { expect, test } from "bun:test";
import { join } from "node:path";

import { repoFiles, ROOT } from "./repo.js";

const POLICY = "packages/contract/src/schemas/credential-policy.ts";

// Credential family markers from the contract policy. A regex literal or a
// RegExp() string embedding one redefines the policy outside its source.
const MARKERS = [
  "ll_agt_",
  "ghp_",
  "gho_",
  "ghs_",
  "ghu_",
  "ghr_",
  "github_pat_",
  "sk-[",
  "AGE-SECRET-KEY",
  "AKIA",
  "ASIA",
  "PRIVATE KEY",
  "PRIVATE[ ]KEY",
] as const;

// A regex literal on one line: /body/flags. The body holds escapes; an
// unescaped "/" ends it. The lookbehind keeps divisions and the second
// slash of "//" from reading as a literal start, and "/" must not open a
// comment. A "/" inside a character class truncates the match early,
// which no credential pattern needs.
const REGEX_LITERAL = /(?<![\]\w$)}"'`/])\/(?!\*)(?:\\.|[^/\\\n])+\/[a-z]*/g;

// A RegExp("...") or new RegExp("...") call with a quoted first argument.
const REGEXP_CALL =
  /\bRegExp\s*\(\s*(?:"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'|`(?:[^`\\\n]|\\.)*`)/g;

function credentialPatternLines(source: string): number[] {
  const lines: number[] = [];
  for (const [index, line] of source.split("\n").entries()) {
    const matches = [...line.matchAll(REGEX_LITERAL), ...line.matchAll(REGEXP_CALL)];
    if (matches.some((match) => MARKERS.some((marker) => match[0].includes(marker)))) {
      lines.push(index + 1);
    }
  }
  return lines;
}

// Kills: the detector missing a credential regex literal or RegExp() string.
test("the detector flags credential patterns and ignores plain strings", () => {
  const snippet = [
    "      /(?<![A-Za-z0-9_-])(?:ll_agt_|ghp_|gho_)[A-Za-z0-9_]{20,}/u.test(content) ||",
    "      /(?<![A-Za-z0-9_-])sk-[A-Za-z0-9_-]{20,}/u.test(content)",
    '      const benign = ["agent", "ll_agt_"];',
    '      const re = new RegExp("AKIA" + "[A-Z0-9]{16}");',
  ].join("\n");
  expect(credentialPatternLines(snippet)).toEqual([1, 2, 4]);
});

// Kills: redefining credential patterns outside credential-policy.ts.
test("credential patterns are defined only in the contract policy", async () => {
  const hits: string[] = [];
  for (const file of await repoFiles("packages/*/src/**/*.ts")) {
    if (file === POLICY) {
      continue;
    }
    const source = await Bun.file(join(ROOT, file)).text();
    for (const line of credentialPatternLines(source)) {
      hits.push(`${file}:${String(line)}`);
    }
  }
  expect(hits).toEqual([]);
});
