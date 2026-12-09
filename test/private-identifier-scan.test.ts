import { expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  DENY_LIST_CATEGORY,
  parseDenyLiterals,
  RULES,
  scanText,
} from "../scripts/private-identifier-scan.js";
import { run } from "../scripts/run.js";
import { ROOT } from "./repo.js";

// Every sample identifier is assembled at runtime from fragments, so this
// file never contains a private shape the gate itself would flag.
const USERS = ["U", "sers"].join("");
const VOLUMES = ["Vol", "umes"].join("");
const HOME = ["ho", "me"].join("");
const LOCAL = ["lo", "cal"].join("");

function hostPath(kind: string, name: string): string {
  return `/${kind}/${name}/`;
}

function ip(...octets: string[]): string {
  return octets.join(".");
}

const PERSON = "example-person";

// Kills: dropping a rule from RULES (each category must stay covered by a positive control).
test("every rule has a positive control", () => {
  const controls: Record<string, string> = {
    "home-path": hostPath(USERS, PERSON),
    "mdns-host": ["node-1", LOCAL].join("."),
    "private-ip": ip("192", "168", "68", "1"),
    email: ["jane.doe", ["example-corp", "com"].join(".")].join("@"),
  };
  expect(Object.keys(controls).sort()).toEqual(RULES.map((rule) => rule.id).sort());
  for (const [id, value] of Object.entries(controls)) {
    expect(scanText(`ref = "${value}"`, "f").map((finding) => finding.category)).toContain(id);
  }
});

// Kills: an over-broad pattern that flags the sandbox home, placeholders,
// documentation IP ranges, file names or allowlisted mail.
test("near misses are clean", () => {
  const clean = [
    `${hostPath(HOME, "sandbox")}writable`,
    `touch ${hostPath(HOME, "sandbox")}/x`,
    ["'/", VOLUMES, "/x'"].join(""),
    hostPath(USERS, "x").slice(0, -1),
    `/.env.${LOCAL}`,
    "localhost",
    "local",
    ip("192", "0", "2", "10"),
    ip("198", "51", "100", "23"),
    ip("203", "0", "113", "7"),
    ip("8", "8", "8", "8"),
    ip("127", "0", "0", "1"),
    ip("172", "32", "0", "1"),
    ["noreply", ["github", "com"].join("@")].join(""),
    ["no-reply", ["example", "invalid"].join(".")].join("@"),
    ["fixture", ["example", "invalid"].join(".")].join("@"),
  ];
  expect(scanText(clean.join("\n"), "f")).toEqual([]);
});

// Kills: findings that echo the matched identifier back into logs.
test("findings never contain the matched text", () => {
  const value = hostPath(VOLUMES, PERSON);
  const findings = scanText(`a\npath = "${value}data"\n`, "notes.txt");
  expect(findings).toEqual([{ file: "notes.txt", line: 2, category: "home-path" }]);
  expect(JSON.stringify(findings)).not.toContain(PERSON);
});

// Kills: the deny-list parser keeping blanks or comments as literals, or
// scanText ignoring the deny-list entirely.
test("the optional deny-list matches its literals", () => {
  expect(parseDenyLiterals("# comment\n\n  literal-one  \nliteral-two\n")).toEqual([
    "literal-one",
    "literal-two",
  ]);
  const text = `ok\nname = literal-two\n`;
  expect(scanText(text, "f")).toEqual([]);
  expect(scanText(text, "f", ["literal-two"])).toEqual([
    { file: "f", line: 2, category: DENY_LIST_CATEGORY },
  ]);
  expect(scanText(text, "f", ["literal-three"])).toEqual([]);
});

async function scanExit(cwd: string, ...args: readonly string[]): Promise<number> {
  const proc = Bun.spawn(
    [process.execPath, join(ROOT, "scripts/private-identifier-scan.ts"), ...args],
    { cwd, stdout: "ignore", stderr: "ignore" },
  );
  return await proc.exited;
}

// Kills: the working-tree scan reading only tracked files, the optional
// deny-list file never being loaded, or a clean tree being reported dirty.
test("the scan covers the tree and loads the optional deny-list", async () => {
  const dir = await mkdtemp(join(tmpdir(), "cell-identifier-scan-"));
  try {
    expect((await run(["git", "init", "-q"], dir)).code).toBe(0);
    expect(await scanExit(dir)).toBe(0);
    await writeFile(join(dir, "notes.txt"), `path = ${hostPath(USERS, PERSON)}repo\n`);
    expect(await scanExit(dir)).toBe(1);
    await rm(join(dir, "notes.txt"));
    expect(await scanExit(dir)).toBe(0);
    const literal = ["zzz-fake", "identifier-7"].join("");
    // The real repository gitignores the deny-list, so the scan never sees it.
    await writeFile(join(dir, ".gitignore"), ".private-identifiers\n");
    await writeFile(join(dir, ".private-identifiers"), `# operator file\n${literal}\n`);
    expect(await scanExit(dir)).toBe(0);
    await writeFile(join(dir, "notes.txt"), `name = ${literal}\n`);
    expect(await scanExit(dir)).toBe(1);
    await rm(join(dir, ".private-identifiers"));
    expect(await scanExit(dir)).toBe(0);
  } finally {
    await rm(dir, { force: true, recursive: true });
  }
});

// Kills: the pre-commit --staged mode scanning the working tree instead of the index.
test("staged mode scans the index, not the working tree", async () => {
  const dir = await mkdtemp(join(tmpdir(), "cell-identifier-staged-"));
  try {
    expect((await run(["git", "init", "-q"], dir)).code).toBe(0);
    await writeFile(join(dir, "notes.txt"), `path = ${hostPath(USERS, PERSON)}repo\n`);
    expect(await scanExit(dir, "--staged")).toBe(0);
    expect((await run(["git", "add", "."], dir)).code).toBe(0);
    expect(await scanExit(dir, "--staged")).toBe(1);
  } finally {
    await rm(dir, { force: true, recursive: true });
  }
});

// Kills: a rule that false-positives on the repository itself.
test("the current tree is clean", async () => {
  expect(await scanExit(ROOT)).toBe(0);
});
