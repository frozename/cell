import { SyncPlanRequestSchema } from "@cell/contract";
import { unknownName } from "@cell/contract/untrusted";
import { expect, test } from "bun:test";

import { entryNames, parseStoredJson } from "../src/untrusted-json.js";
import { parseWorkspace, type WorkspaceRecord } from "../src/workspace-state.js";

const metadata = { size: 0, mtime: 1_700_000_000, mode: 0o755 };
const manifest = [
  { path: "é ", type: "directory", ...metadata },
  { path: 'é /"\\😀', type: "file", ...metadata, size: 3, sha256: "a".repeat(64) },
  { path: "link", type: "symlink", ...metadata, link: "é " },
];
const stored = JSON.stringify(manifest);

/** The record by the definition: the whole text parsed as JSON and then checked. */
function expected(text: string, ready: 0 | 1): WorkspaceRecord {
  const corrupt = { ready: false, reason: "workspace_row_corrupt" } as const;
  try {
    const value: unknown = JSON.parse(text);
    const parsed = SyncPlanRequestSchema.shape.args.safeParse({ manifest: value });
    if (!parsed.success) return corrupt;
    return ready === 1
      ? { ready: true, manifest: parsed.data.manifest }
      : { ready: false, reason: "workspace_unready" };
  } catch {
    return corrupt;
  }
}

const damaged = [
  ...[
    "",
    " ",
    "null",
    "0",
    '"text"',
    "{}",
    "[]",
    " [ ] ",
    "[[]]",
    "[null]",
    "[{}]",
    `\ufeff${stored}`,
  ],
  ...[
    `${stored}]`,
    `${stored} `,
    `[${stored}]`,
    `{"manifest":${stored}}`,
    stored.replace("[", "{"),
  ],
  ...[stored.replace('"mode"', '"other"'), stored.replace('"mode"', '"__proto__"')],
  ...[stored.replace("{", '{"other":1,'), stored.replace("{", '{"type":"file",')],
  ...[
    stored.replace("[", "[1,"),
    stored.replace("1700000000", "1.7e9"),
    stored.replace("0,", "00,"),
  ],
  stored.replace("link", "\0"),
];

// Kills: giving a stored manifest any other record than JSON.parse and the schema give it, whether it is whole, cut or damaged.
test("a stored manifest has the record its JSON gives", () => {
  const cut = Array.from({ length: stored.length + 1 }, (_, length) => stored.slice(0, length));
  const seen = new Set<string>();
  for (const text of [...cut, ...damaged])
    for (const ready of [0, 1] as const) {
      const record = parseWorkspace({ ready, generation: 1, manifest: text });
      expect(record).toEqual(expected(text, ready));
      seen.add(record.ready ? "ready" : record.reason);
    }
  expect(seen).toEqual(new Set(["ready", "workspace_row_corrupt", "workspace_unready"]));
});

// Kills: limiting what a stored text may hold, keeping a name that was not asked for, or giving a value for text that is not JSON.
test("a stored text gives the value of its JSON with only the asked names", () => {
  const long = Array.from({ length: 200_000 }, (_, index) => index);
  expect(parseStoredJson(JSON.stringify(long))).toEqual(long);
  expect(parseStoredJson(stored, entryNames)).toEqual(manifest);
  expect(parseStoredJson('[{"path":"a","other":1}]', entryNames)).toEqual([
    { path: "a", [unknownName]: 1 },
  ]);
  for (const text of ["", "[", "[1,]", "{oops", "undefined", '["\n"]'])
    expect(parseStoredJson(text)).toBeUndefined();
});
