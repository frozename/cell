import * as contract from "@cell/contract";
import { expect, test } from "bun:test";

import { execToken } from "./exec-token-fixture.js";
const digest = "a".repeat(64);
const metadata = { path: "src/main.ts", size: 10, mtime: 0, mode: 0o644 };
const file = { ...metadata, type: "file", sha256: digest };
const dir = { ...metadata, path: "src", type: "directory", size: 0 };
const link = { ...metadata, path: "src/link", type: "symlink", size: 0, link: "../root.txt" };
const request = (
  verb: string,
  args: unknown,
): { verb: string; execToken: string; args: unknown } => ({ verb, execToken, args });
const deniedComponents = [
  ".EnV",
  ".eNv.test",
  ".PEM",
  "key.PeM",
  "ID_RSA",
  "iD_ed25519_test",
  ".NPMRC",
  "CREDENTIALS",
  "Credentials-cache",
  ".NeTrC",
  "key.PpK",
  "key.P12",
  "key.PFX",
  "id_DSA.bak",
  "id_ECDSA",
  ".NPMRC.sample",
  ".Git-Credentials",
  ".PGPASS",
  ".PYPIRC",
  ".DoCkErCfG",
];

// Kills: dropping a deny-list pattern, requiring case-sensitive matching, or applying it to unknown entry types.
test.each(deniedComponents)("sync-plan restricts %s only as a regular filename", (component) => {
  const deniedDir = { ...dir, path: component };
  const deniedFile = { ...file, path: `${component}/main.ts` };
  const regularFile = { ...file, path: `src/${component}` };
  expect(contract.ManifestEntrySchema.safeParse(regularFile).success).toBe(false);
  for (const [manifest, valid] of [
    [[deniedDir], true],
    [[deniedDir, deniedFile], true],
    [[dir, regularFile], false],
  ] as const) {
    expect(
      contract.SyncPlanRequestSchema.safeParse(request("sync-plan", { manifest })).success,
    ).toBe(valid);
  }
  for (const path of [`${component}/main.ts`, `src/${component}`]) {
    const plan = { planId: "p", need: [], remove: [] };
    expect(contract.SyncPlanResponseSchema.safeParse({ ...plan, need: [path] }).success).toBe(true);
    expect(contract.SyncPlanResponseSchema.safeParse({ ...plan, remove: [path] }).success).toBe(
      true,
    );
  }
});

// Kills: checking only a normalized path, rejecting a credential-shaped directory, or following links to denied files.
test("sync-plan applies protection during traversal and basename denial to typed targets", () => {
  for (const [target, valid] of [
    ["../.EnV/../safe.txt", true],
    ["../.GIT/../safe.txt", false],
    ["../node_modules/../safe.txt", false],
  ] as const) {
    const header = request("sync-plan", { manifest: [dir, { ...link, link: target }] });
    expect(contract.SyncPlanRequestSchema.safeParse(header).success).toBe(valid);
  }
  const alias = { ...link, path: "src/alias", link: ".env" };
  const entry = { ...dir, path: "src/.env" };
  for (const [target, valid] of [
    [entry, true],
    [{ ...file, path: entry.path }, false],
  ] as const) {
    const header = request("sync-plan", {
      manifest: [dir, alias, { ...link, link: "alias" }, target],
    });
    expect(contract.SyncPlanRequestSchema.safeParse(header).success).toBe(valid);
  }
});

// Kills: bypassing basename checks at either fs read or fs write, or checking directory components.
test("fs reads and writes reject denied regular-file basenames only", () => {
  for (const [path, valid] of [
    ["dir/.NetRC", false],
    ["dir/ID_RSA/safe.txt", true],
  ] as const) {
    expect(contract.FsRequestSchema.safeParse(request("fs", { op: "read", path })).success).toBe(
      valid,
    );
    expect(
      contract.FsRequestSchema.safeParse(request("fs", { op: "write", path, data: "" })).success,
    ).toBe(valid);
  }
});

const deniedFsPath = "dir/.EnV";

// Kills: applying a regular-file basename policy to untyped stat paths or directory bases.
test.each([
  { op: "stat", path: deniedFsPath },
  { op: "list", path: deniedFsPath },
  { op: "glob", path: deniedFsPath, pattern: "**" },
])("fs $op allows a credential-shaped request path without a known file type", (args) => {
  expect(contract.FsRequestSchema.safeParse(request("fs", args)).success).toBe(true);
});

// Kills: applying filename policy to literal or wildcard components of a glob pattern.
test("fs glob accepts credential-shaped patterns, including before later wildcards", () => {
  for (const pattern of [deniedFsPath, `**/${deniedFsPath}/*`]) {
    const header = request("fs", { op: "glob", path: ".", pattern });
    expect(contract.FsRequestSchema.safeParse(header).success).toBe(true);
  }
  const header = request("fs", { op: "glob", path: ".", pattern: "dir/id_?" });
  expect(contract.FsRequestSchema.safeParse(header).success).toBe(true);
});

// Kills: ignoring known file types or inferring a file type from untyped result paths.
test.each([
  [{ op: "stat", entry: { ...file, path: deniedFsPath } }, false],
  [{ op: "stat", entry: { ...dir, path: deniedFsPath } }, true],
  [{ op: "stat", entry: { ...link, path: deniedFsPath } }, true],
  [{ op: "list", paths: [deniedFsPath, "dir/README"] }, true],
  [{ op: "glob", paths: [deniedFsPath] }, true],
] as const)("fs result %o checks known file types only", (result, valid) => {
  expect(contract.FsResponseSchema.safeParse(result).success).toBe(valid);
});

// Kills: widening exact-name or anchored wildcard matches, or using Unicode instead of ASCII case folding.
test("the path deny-list accepts names that only resemble its patterns", () => {
  for (const component of [
    "a.env",
    "key.pem.txt",
    "key_id_",
    "id_demo",
    "bunfig.toml",
    ".npmrc-backup",
    "mycredentials",
    ".netrc.txt",
    "credentialſ",
  ]) {
    const path = `src/${component}`;
    const header = request("sync-plan", { manifest: [dir, { ...file, path }] });
    expect(contract.SyncPlanRequestSchema.safeParse(header).success).toBe(true);
    expect(contract.FsRequestSchema.safeParse(request("fs", { op: "read", path })).success).toBe(
      true,
    );
  }
});
