import { expect, test } from "bun:test";
import { mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  DENY_LIST_CATEGORY,
  parseDenyLiterals,
  RULES,
  scanBytes,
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

function email(local: string, domain: string): string {
  return `${local}@${domain}`;
}

const PERSON = "example-person";

// Kills: dropping a rule from RULES (each category must stay covered by a positive control).
test("every rule has a positive control", () => {
  const controls: Record<string, string> = {
    "home-or-volume-path": hostPath(USERS, PERSON),
    "mdns-host": ["node-1", LOCAL].join("."),
    "private-network-address": ip("192", "168", "68", "1"),
    email: email("jane.doe", ["private-domain", "com"].join(".")),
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
    email("noreply", "users.noreply.github.com"),
    email("noreply", "noreply.github.com"),
    email("fixture", "example.com"),
    email("fixture", "demo.example"),
    email("fixture", "demo.test"),
    email("fixture", "demo.invalid"),
    email("fixture", "demo.localhost"),
  ];
  expect(scanText(clean.join("\n"), "f")).toEqual([]);
  const newlyCovered = [
    email("noreply", ["private-domain", "com"].join(".")),
    email("no-reply", ["private-domain", "com"].join(".")),
    ["_service._tcp", LOCAL].join("."),
    `Host.${LOCAL.toUpperCase()}`,
    ip("100", "64", "0", "1"),
    ip("100", "127", "0", "1"),
    `[${["fc00", "", "1"].join(":")}]`,
    `[${["fe80", "", "1"].join(":")}]`,
    ["", "root", "workspace"].join("/"),
    ["C:", "Users", "someone", "repo"].join("\\"),
    hostPath(USERS, "someone").slice(0, -1),
  ];
  const newCategories = scanText(newlyCovered.join("\n"), "f").map((finding) => finding.category);
  // Each noreply-style local part on a private domain is flagged on its own line.
  for (const sample of newlyCovered.slice(0, 2)) {
    expect(scanText(sample, "f").map((finding) => finding.category)).toEqual(["email"]);
  }
  expect(newCategories).toContain("email");
  expect(newCategories).toContain("mdns-host");
  expect(newCategories).toContain("private-network-address");
  expect(newCategories).toContain("home-or-volume-path");
});

// Kills: findings that echo the matched identifier back into logs.
test("findings never contain the matched text", () => {
  const value = hostPath(VOLUMES, PERSON);
  const findings = scanText(`a\npath = "${value}data"\n`, "notes.txt");
  expect(findings).toEqual([{ file: "notes.txt", line: 2, category: "home-or-volume-path" }]);
  expect(JSON.stringify(findings)).not.toContain(PERSON);
});

// Kills: NUL bytes hiding text portions, or private source shapes in paths being skipped.
test("text portions and path names are scanned", () => {
  const withNul = new TextEncoder().encode(`prefix\0${hostPath(USERS, PERSON)}repo`);
  expect(scanBytes(withNul, "plain.txt")).toEqual([
    { file: "plain.txt", line: 1, category: "home-or-volume-path" },
  ]);
  expect(scanText(`${hostPath(USERS, PERSON)}repo`, "f")).toEqual([
    { file: "f", line: 1, category: "home-or-volume-path" },
  ]);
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

interface ScanResult {
  readonly code: number;
  readonly stderr: string;
}

// The spawned scanner gets an explicit environment so CELL_PRIVATE_DENY and
// CELL_DENY_REQUIRED are absent unless a case sets them.
async function scanExit(
  cwd: string,
  args: readonly string[] = [],
  env: Readonly<Record<string, string>> = {},
): Promise<ScanResult> {
  const proc = Bun.spawn(
    [process.execPath, join(ROOT, "scripts/private-identifier-scan.ts"), ...args],
    { cwd, stdout: "ignore", stderr: "pipe", env: { PATH: process.env["PATH"] ?? "", ...env } },
  );
  const [stderr, code] = await Promise.all([new Response(proc.stderr).text(), proc.exited]);
  return { code, stderr };
}

async function git(cwd: string, ...args: readonly string[]): Promise<number> {
  return (await run(["git", ...args], cwd)).code;
}

// Kills: the working-tree scan reading only tracked files, the optional
// deny-list file never being loaded, or a clean tree being reported dirty.
test("the scan covers the tree and loads the optional deny-list", async () => {
  const dir = await mkdtemp(join(tmpdir(), "cell-identifier-scan-"));
  try {
    expect((await run(["git", "init", "-q"], dir)).code).toBe(0);
    expect((await scanExit(dir)).code).toBe(0);
    await writeFile(join(dir, "notes.txt"), `path = ${hostPath(USERS, PERSON)}repo\n`);
    expect((await scanExit(dir)).code).toBe(1);
    await rm(join(dir, "notes.txt"));
    expect((await scanExit(dir)).code).toBe(0);
    const literal = ["zzz-fake", "identifier-7"].join("");
    // The real repository gitignores the deny-list, so the scan never sees it.
    await writeFile(join(dir, ".gitignore"), ".private-identifiers\n");
    await writeFile(join(dir, ".private-identifiers"), `# operator file\n${literal}\n`);
    expect((await scanExit(dir)).code).toBe(0);
    await writeFile(join(dir, "notes.txt"), `name = ${literal}\n`);
    expect((await scanExit(dir)).code).toBe(1);
    await rm(join(dir, ".private-identifiers"));
    expect((await scanExit(dir)).code).toBe(0);
  } finally {
    await rm(dir, { force: true, recursive: true });
  }
});

// Kills: the history mode scanning only current files or omitting changes on any ref.
test("history mode finds removed identifiers on refs", async () => {
  const dir = await mkdtemp(join(tmpdir(), "cell-identifier-history-"));
  try {
    expect(await git(dir, "init", "-q")).toBe(0);
    expect(await git(dir, "config", "user.name", "Example User")).toBe(0);
    expect(await git(dir, "config", "user.email", "fixture@example.com")).toBe(0);
    await writeFile(join(dir, "notes.txt"), `old = ${hostPath(USERS, PERSON)}repo\n`);
    expect(await git(dir, "add", ".")).toBe(0);
    expect(await git(dir, "commit", "-qm", "first")).toBe(0);
    await writeFile(join(dir, "notes.txt"), "clean now\n");
    expect(await git(dir, "commit", "-qam", "remove old value")).toBe(0);
    expect((await scanExit(dir)).code).toBe(0);
    expect((await scanExit(dir, ["--history"])).code).toBe(1);
  } finally {
    await rm(dir, { force: true, recursive: true });
  }
});

// Kills: symlink targets escaping filename and content scanning.
test("tree scan examines symlink target text", async () => {
  const dir = await mkdtemp(join(tmpdir(), "cell-identifier-link-"));
  try {
    expect(await git(dir, "init", "-q")).toBe(0);
    await symlink(hostPath(USERS, PERSON), join(dir, "link"));
    expect((await scanExit(dir)).code).toBe(1);
    await rm(join(dir, "link"));
    await writeFile(join(dir, email("person", "private-domain.com")), "clean\n");
    expect((await scanExit(dir)).code).toBe(1);
  } finally {
    await rm(dir, { force: true, recursive: true });
  }
});

// Kills: an oversized text file disappearing from the scan without failing closed.
test("oversized tree files fail closed", async () => {
  const dir = await mkdtemp(join(tmpdir(), "cell-identifier-oversized-"));
  try {
    expect(await git(dir, "init", "-q")).toBe(0);
    await writeFile(join(dir, "large.txt"), "x".repeat(5_000_001));
    expect(await git(dir, "add", "large.txt")).toBe(0);
    expect((await scanExit(dir)).code).toBe(1);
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
    expect((await scanExit(dir, ["--staged"])).code).toBe(0);
    expect((await run(["git", "add", "."], dir)).code).toBe(0);
    expect((await scanExit(dir, ["--staged"])).code).toBe(1);
  } finally {
    await rm(dir, { force: true, recursive: true });
  }
});

// Kills: the env deny literals never reaching the tree scan.
test("the tree scan applies deny literals from CELL_PRIVATE_DENY", async () => {
  const dir = await mkdtemp(join(tmpdir(), "cell-identifier-env-tree-"));
  try {
    expect((await run(["git", "init", "-q"], dir)).code).toBe(0);
    const literal = ["zzq-fake", "denylit-9"].join("");
    await writeFile(join(dir, "notes.txt"), `name = ${literal}\n`);
    expect((await scanExit(dir)).code).toBe(0);
    const hit = await scanExit(dir, [], { CELL_PRIVATE_DENY: literal });
    expect(hit.code).toBe(1);
    expect(hit.stderr).not.toContain(literal);
  } finally {
    await rm(dir, { force: true, recursive: true });
  }
});

// Kills: history mode never threading the env deny literals into the added-line scan.
test("history mode applies deny literals from CELL_PRIVATE_DENY", async () => {
  const dir = await mkdtemp(join(tmpdir(), "cell-identifier-env-history-"));
  try {
    expect(await git(dir, "init", "-q")).toBe(0);
    expect(await git(dir, "config", "user.name", "Example User")).toBe(0);
    expect(await git(dir, "config", "user.email", "fixture@example.com")).toBe(0);
    const literal = ["zzq-fake", "denylit-9"].join("");
    await writeFile(join(dir, "notes.txt"), `name = ${literal}\n`);
    expect(await git(dir, "add", ".")).toBe(0);
    expect(await git(dir, "commit", "-qm", "add literal")).toBe(0);
    await writeFile(join(dir, "notes.txt"), "clean\n");
    expect(await git(dir, "commit", "-qam", "remove literal")).toBe(0);
    expect((await scanExit(dir, ["--history"])).code).toBe(0);
    const hit = await scanExit(dir, ["--history"], { CELL_PRIVATE_DENY: literal });
    expect(hit.code).toBe(1);
    expect(hit.stderr).not.toContain(literal);
  } finally {
    await rm(dir, { force: true, recursive: true });
  }
});

// Kills: history mode scanning added lines but not the changed paths for deny literals.
test("history mode flags a deny literal in a committed path", async () => {
  const dir = await mkdtemp(join(tmpdir(), "cell-identifier-env-path-"));
  try {
    expect(await git(dir, "init", "-q")).toBe(0);
    expect(await git(dir, "config", "user.name", "Example User")).toBe(0);
    expect(await git(dir, "config", "user.email", "fixture@example.com")).toBe(0);
    const literal = ["zzq-fake", "denylit-9"].join("");
    await writeFile(join(dir, `${literal}.txt`), "clean\n");
    expect(await git(dir, "add", ".")).toBe(0);
    expect(await git(dir, "commit", "-qm", "add named file")).toBe(0);
    await rm(join(dir, `${literal}.txt`));
    expect(await git(dir, "commit", "-qam", "remove named file")).toBe(0);
    expect((await scanExit(dir, ["--history"])).code).toBe(0);
    const hit = await scanExit(dir, ["--history"], { CELL_PRIVATE_DENY: literal });
    expect(hit.code).toBe(1);
    expect(hit.stderr).not.toContain(literal);
  } finally {
    await rm(dir, { force: true, recursive: true });
  }
});

// Kills: a missing secret passing silently when the gate is marked required.
test("CELL_DENY_REQUIRED fails closed with no deny literals", async () => {
  const dir = await mkdtemp(join(tmpdir(), "cell-identifier-required-"));
  try {
    expect(await git(dir, "init", "-q")).toBe(0);
    expect(await git(dir, "config", "user.name", "Example User")).toBe(0);
    expect(await git(dir, "config", "user.email", "fixture@example.com")).toBe(0);
    await writeFile(join(dir, "notes.txt"), "clean\n");
    expect(await git(dir, "add", ".")).toBe(0);
    expect(await git(dir, "commit", "-qm", "clean")).toBe(0);
    const env = { CELL_DENY_REQUIRED: "true" };
    expect((await scanExit(dir, [], env)).code).not.toBe(0);
    expect((await scanExit(dir, ["--history"], env)).code).not.toBe(0);
  } finally {
    await rm(dir, { force: true, recursive: true });
  }
});

// Kills: a failure or a silent skip when the env deny list is optional and empty.
test("an empty CELL_PRIVATE_DENY prints a notice and continues", async () => {
  const dir = await mkdtemp(join(tmpdir(), "cell-identifier-notice-"));
  try {
    expect(await git(dir, "init", "-q")).toBe(0);
    const unset = await scanExit(dir);
    expect(unset.code).toBe(0);
    expect(unset.stderr).toContain("::notice::");
    const off = await scanExit(dir, [], { CELL_DENY_REQUIRED: "false" });
    expect(off.code).toBe(0);
    expect(off.stderr).toContain("::notice::");
  } finally {
    await rm(dir, { force: true, recursive: true });
  }
});

// Kills: --pr-text scanning nothing, or echoing a matched private shape.
test("--pr-text flags private shapes in title, body and commit messages", async () => {
  const dir = await mkdtemp(join(tmpdir(), "cell-identifier-prtext-"));
  try {
    expect(await git(dir, "init", "-q")).toBe(0);
    expect(await git(dir, "config", "user.name", "Example User")).toBe(0);
    expect(await git(dir, "config", "user.email", "fixture@example.com")).toBe(0);
    await writeFile(join(dir, "notes.txt"), "base\n");
    expect(await git(dir, "add", ".")).toBe(0);
    expect(await git(dir, "commit", "-qm", "base")).toBe(0);
    const base = (await run(["git", "rev-parse", "HEAD"], dir)).stdout.trim();
    await writeFile(join(dir, "notes.txt"), "change\n");
    const shape = hostPath(USERS, PERSON);
    expect(await git(dir, "commit", "-qam", `subject ${shape}`)).toBe(0);
    const head = (await run(["git", "rev-parse", "HEAD"], dir)).stdout.trim();

    const clean = await scanExit(dir, ["--pr-text"], {
      PR_TITLE: "clean title",
      PR_BODY: "clean body",
      PR_BASE_SHA: base,
      PR_HEAD_SHA: base,
    });
    expect(clean.code).toBe(0);

    const titled = await scanExit(dir, ["--pr-text"], {
      PR_TITLE: `review ${shape}`,
      PR_BODY: "",
      PR_BASE_SHA: base,
      PR_HEAD_SHA: base,
    });
    expect(titled.code).toBe(1);
    expect(titled.stderr).not.toContain(PERSON);

    const bodied = await scanExit(dir, ["--pr-text"], {
      PR_TITLE: "",
      PR_BODY: `details ${shape}`,
      PR_BASE_SHA: base,
      PR_HEAD_SHA: base,
    });
    expect(bodied.code).toBe(1);
    expect(bodied.stderr).not.toContain(PERSON);

    const ranged = await scanExit(dir, ["--pr-text"], {
      PR_TITLE: "clean title",
      PR_BODY: "clean body",
      PR_BASE_SHA: base,
      PR_HEAD_SHA: head,
    });
    expect(ranged.code).toBe(1);
    expect(ranged.stderr).not.toContain(PERSON);
  } finally {
    await rm(dir, { force: true, recursive: true });
  }
});

// Kills: a rule that false-positives on the repository itself.
test("the current tree is clean", async () => {
  expect((await scanExit(ROOT)).code).toBe(0);
});
