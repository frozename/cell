import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, posix } from "node:path";

import type { SnapshotFile, SnapshotManifest } from "../scripts/export-snapshot-verify.js";
import type { StalenessReport } from "../scripts/snapshot-check.js";

import {
  comparePaths,
  sha256,
  treeDigest,
  verifySnapshot,
} from "../scripts/export-snapshot-verify.js";
import { exportSnapshot, scanSnapshotFile } from "../scripts/export-snapshot.js";
import { run } from "../scripts/run.js";
import { MAX_SCAN_BYTES } from "../scripts/scan-plumbing.js";
import { reproduceSnapshot, snapshotStaleness } from "../scripts/snapshot-check.js";

const ROOT = join(import.meta.dir, "..");
const PACKAGES = ["backends", "contract", "executor", "node", "sdk"];
const MANIFEST = "cell-snapshot.json";
const COMMAND = "scripts/export-snapshot.ts";

async function inTemp(check: (temp: string) => Promise<void>): Promise<void> {
  const temp = await mkdtemp(join(tmpdir(), "cell-snapshot-"));
  try {
    await check(temp);
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}

async function runBun(
  argv: readonly string[],
  cwd: string = ROOT,
  restrictedUmask = false,
): Promise<{ code: number; output: string }> {
  const bun = [process.execPath, "--no-env-file", ...argv];
  const cmd = restrictedUmask ? ["bash", "-c", 'umask 077; exec "$@"', "bun", ...bun] : bun;
  const proc = Bun.spawn(cmd, {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
  });
  const [code, stdout, stderr] = await Promise.all([
    proc.exited,
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  return { code, output: stdout + stderr };
}

// Kills: emitting nondeterministic manifest bytes or inheriting the caller's umask.
test("exports deterministic file bytes and modes at HEAD", async () => {
  await inTemp(async (temp) => {
    const first = join(temp, "first");
    const second = join(temp, "second");
    await mkdir(second);
    const cli = await runBun([COMMAND, "export", "--out", first], ROOT, true);
    expect(cli.code, cli.output).toBe(0);
    const head = (await run(["git", "rev-parse", "HEAD"], ROOT)).stdout.trim();
    const manifest = await exportSnapshot(ROOT, second, head);
    expect(manifest.commit).toBe(head);
    expect(manifest.schema).toBe("cell-snapshot/v1");
    expect(cli.output).toBe(
      `${head} ${String(manifest.files.length)} files ${manifest.treeDigest}\n`,
    );
    const paths = manifest.files.map((file) => file.path);
    expect(paths).toEqual([...paths].sort());
    const digest = createHash("sha256");
    for (const { path, size, sha256 } of manifest.files) {
      const bytes = await readFile(join(first, path));
      expect(bytes.byteLength).toBe(size);
      expect(createHash("sha256").update(bytes).digest("hex")).toBe(sha256);
      digest.update(`${sha256}  ${path}\n`);
    }
    expect(manifest.treeDigest).toBe(digest.digest("hex"));
    const directories = new Set(["."]);
    for (const path of [MANIFEST, ...paths]) {
      expect(await readFile(join(first, path))).toEqual(await readFile(join(second, path)));
      expect((await stat(join(first, path))).mode & 0o777).toBe(0o644);
      for (let dir = posix.dirname(path); dir !== "."; dir = posix.dirname(dir)) {
        directories.add(dir);
      }
    }
    for (const dir of directories) expect((await stat(join(first, dir))).mode & 0o777).toBe(0o755);
  });
}, 120_000);

async function fixtureGit(root: string, ...args: string[]): Promise<string> {
  const { code, stdout } = await run(["git", ...args], root);
  expect(code, args.join(" ")).toBe(0);
  return stdout.trim();
}

async function fixtureFile(
  root: string,
  path: string,
  content: string | Uint8Array,
): Promise<void> {
  const absolute = join(root, path);
  await mkdir(dirname(absolute), { recursive: true });
  await writeFile(absolute, content);
}

async function commitFixture(repo: string, message: string): Promise<string> {
  await fixtureGit(repo, "add", ".");
  await fixtureGit(
    repo,
    "-c",
    "user.name=cell",
    "-c",
    "user.email=cell@example.com",
    "commit",
    "--quiet",
    "-m",
    message,
  );
  return await fixtureGit(repo, "rev-parse", "HEAD");
}

const SECCOMP_FILES = ["LICENSE.Apache-2.0", "NOTICE", "check-build.json", "terminal.json"];

async function seedFixture(repo: string, image: string | Uint8Array): Promise<string> {
  await mkdir(repo);
  await fixtureGit(repo, "init", "--quiet", "--initial-branch=main");
  await fixtureFile(repo, "package.json", '{"packageManager":"bun@1.4.3"}');
  await fixtureFile(repo, "LICENSE", "snapshot-marker\n");
  await fixtureFile(repo, "images/Containerfile", image);
  await fixtureFile(repo, "scripts/export-snapshot-verify.ts", "export {};\n");
  await fixtureFile(repo, "packages/contract/fixtures/sandbox-v1/exit-table.json", "{}");
  for (const name of SECCOMP_FILES)
    await fixtureFile(repo, `packages/backends/fixtures/seccomp/${name}`, "{}");
  for (const pkg of PACKAGES) {
    await fixtureFile(repo, `packages/${pkg}/package.json`, '{"version":"0.0.0"}');
    await fixtureFile(repo, `packages/${pkg}/src/index.ts`, `export const ${pkg} = 1;\n`);
  }
  return await commitFixture(repo, "snapshot fixture");
}

// Kills: using checkout bytes for a pinned revision, decoding blobs as text, or ignoring operator literals.
test("exports committed bytes and fails closed on the checkout deny-list", async () => {
  await inTemp(async (temp) => {
    const repo = join(temp, "source");
    const image = new Uint8Array([0xef, 0xbb, 0xbf, 0xff, 0x0a]);
    await seedFixture(repo, image);
    await fixtureGit(repo, "tag", "pinned");
    await fixtureFile(repo, "LICENSE", "uncommitted\n");
    const snap = join(temp, "snapshot");
    const manifest = await exportSnapshot(repo, snap, "pinned");
    expect(manifest.commit).toBe(await fixtureGit(repo, "rev-parse", "pinned"));
    expect(await readFile(join(snap, "LICENSE"), "utf8")).toBe("snapshot-marker\n");
    expect(await readFile(join(snap, "images/Containerfile"))).toEqual(Buffer.from(image));

    await writeFile(join(repo, ".private-identifiers"), "snapshot-marker\n");
    const refused = join(temp, "refused");
    const result = await runBun([join(ROOT, COMMAND), "export", "--out", refused], repo);
    expect(result).toEqual({ code: 1, output: "LICENSE:1 operator-literal\n" });
    expect(await Bun.file(join(refused, MANIFEST)).exists()).toBe(false);
    expect((await readdir(temp)).sort()).toEqual(["snapshot", "source"]);
  });
}, 120_000);

// Kills: accepting a nonempty output or creating output inside the checkout through a symlink.
test("refuses unsafe output locations without writing to them", async () => {
  await inTemp(async (temp) => {
    const keep = join(temp, "keep");
    await writeFile(keep, "keep");
    const occupied = await runBun([COMMAND, "export", "--commit", "HEAD", "--out", temp]);
    expect(occupied).toEqual({ code: 2, output: "output directory is not empty\n" });
    expect(await readFile(keep, "utf8")).toBe("keep");

    const alias = join(temp, "checkout");
    await symlink(ROOT, alias);
    const inside = await runBun([COMMAND, "export", "--out", join(alias, "not-an-output")]);
    expect(inside).toEqual({ code: 2, output: "output must be outside the repository\n" });
  });
}, 120_000);

// Kills: failing to accept both pins together or omitting the verified digest.
test("verifies and prints a matching pinned tree digest", async () => {
  await inTemp(async (temp) => {
    const snap = join(temp, "snapshot");
    const { commit, treeDigest } = await exportSnapshot(ROOT, snap);
    expect(
      await runBun([COMMAND, "verify", snap, "--commit", commit, "--tree-digest", treeDigest]),
    ).toEqual({ code: 0, output: `treeDigest ${treeDigest}\n` });
  });
}, 120_000);

// Kills: ignoring a supplied tree digest or reporting a mismatch as a usage error.
test("reports a different pinned tree digest as drift", async () => {
  await inTemp(async (temp) => {
    const snap = join(temp, "snapshot");
    const { commit, treeDigest } = await exportSnapshot(ROOT, snap);
    const pin = (treeDigest.startsWith("0") ? "1" : "0") + treeDigest.slice(1);
    expect(
      await runBun([COMMAND, "verify", snap, "--tree-digest", pin, "--commit", commit]),
    ).toEqual({ code: 1, output: "treeDigest differs from pinned value\n" });
  });
}, 120_000);

// Kills: treating a wrong-length or noncanonical tree digest as a valid pin.
test("rejects malformed pinned tree digests as usage errors", async () => {
  await inTemp(async (temp) => {
    for (const digest of ["a".repeat(63), "a".repeat(65), "G".repeat(64), "A".repeat(64)]) {
      const result = await runBun([COMMAND, "verify", temp, "--tree-digest", digest]);
      expect(result.code, result.output).toBe(2);
      expect(result.output).toMatch(/^usage: .*--tree-digest/);
    }
  });
});

// Kills: accepting uppercase SHAs in verify or letting Git normalize them in export.
test("rejects an uppercase commit pin in verify and export", async () => {
  await inTemp(async (temp) => {
    const snap = join(temp, "snapshot");
    const { commit } = await exportSnapshot(ROOT, snap);
    const upper = commit.toUpperCase();
    expect(upper).not.toBe(commit);
    const verify = await runBun([COMMAND, "verify", snap, "--commit", upper]);
    expect(verify.code, verify.output).toBe(2);
    expect(verify.output).toStartWith("usage: ");
    const out = join(temp, "uppercase");
    const exported = await runBun([COMMAND, "export", "--out", out, "--commit", upper]);
    expect(exported.code, exported.output).toBe(2);
    expect(await Bun.file(join(out, MANIFEST)).exists()).toBe(false);
  });
}, 120_000);

async function expectVerification(snap: string, code: 0 | 1, lines: string[]): Promise<void> {
  expect(await verifySnapshot(snap)).toEqual({ code, lines });
  const cli = await runBun(["verify-snapshot.ts", "."], snap);
  expect(cli).toEqual({ code, output: lines.map((line) => `${line}\n`).join("") });
}

// Kills: following dependency links, swallowing file drift, or relying on repo imports for verification.
test("reports identical drift from the API and the standalone copy", async () => {
  await inTemp(async (temp) => {
    const snap = join(temp, "snapshot");
    const { commit, treeDigest } = await exportSnapshot(ROOT, snap);
    expect(await runBun([COMMAND, "verify", snap, "--commit", commit])).toEqual({
      code: 0,
      output: `treeDigest ${treeDigest}\n`,
    });
    await expectVerification(snap, 0, [`treeDigest ${treeDigest}`]);

    const sdk = join(snap, "packages/sdk");
    const modules = join(sdk, "node_modules");
    await mkdir(modules);
    await symlink("../../contract", join(modules, "linked"));
    await symlink("../sdk/node_modules", join(snap, "packages/contract/node_modules"));
    await expectVerification(snap, 0, [`treeDigest ${treeDigest}`]);

    await writeFile(join(sdk, MANIFEST), "{}");
    await expectVerification(snap, 1, ["added packages/sdk/cell-snapshot.json"]);
    await rm(join(snap, "LICENSE"));
    await expectVerification(snap, 1, ["removed LICENSE", "added packages/sdk/cell-snapshot.json"]);
    const pkg = join(sdk, "package.json");
    const bytes = await readFile(pkg);
    bytes[0] = 0x20;
    await writeFile(pkg, bytes);
    await expectVerification(snap, 1, [
      "removed LICENSE",
      "added packages/sdk/cell-snapshot.json",
      "modified packages/sdk/package.json",
    ]);
    const helper = "packages/backends/src/linux/dependency-helper.ts";
    await rm(join(snap, helper));
    await symlink(join(ROOT, helper), join(snap, helper));
    await expectVerification(snap, 1, [
      "removed LICENSE",
      `modified ${helper}`,
      "added packages/sdk/cell-snapshot.json",
      "modified packages/sdk/package.json",
    ]);
  });
}, 120_000);

// Kills: trusting malformed manifest paths, ignoring the expected commit, or trusting treeDigest.
test("validates the manifest before comparing files", async () => {
  await inTemp(async (temp) => {
    const snap = join(temp, "snapshot");
    const manifest = await exportSnapshot(ROOT, snap);
    const badSha = "0".repeat(40);
    expect(await verifySnapshot(snap, badSha)).toEqual({
      code: 2,
      lines: ["manifest commit mismatch"],
    });
    const path = join(snap, MANIFEST);
    for (const unsafe of [
      "/LICENSE",
      "../LICENSE",
      "packages//sdk",
      "packages\\sdk",
      "C:/LICENSE",
    ]) {
      await writeFile(
        path,
        JSON.stringify({ ...manifest, files: [{ path: unsafe, size: 0, sha256: "0".repeat(64) }] }),
      );
      expect(await verifySnapshot(snap)).toEqual({
        code: 2,
        lines: ["missing or invalid snapshot manifest"],
      });
    }
    await writeFile(path, JSON.stringify({ ...manifest, treeDigest: "0".repeat(64) }));
    await expectVerification(snap, 1, ["manifest treeDigest mismatch"]);
  });
}, 120_000);

function runtimeSpecifiers(source: string): string[] {
  const json = /from ["']([^"']+)["'] with \{ type: ["']json["'] \}/g;
  const urls = /new URL\(["']([^"']+)["'], import\.meta\.url\)/g;
  return [...source.matchAll(json), ...source.matchAll(urls)].flatMap(([, specifier]) =>
    specifier?.startsWith(".") === true ? [specifier] : [],
  );
}

// Kills: exporting test/config files, rewriting package manifests, or dropping relative runtime assets.
test("includes only the shipping closure and its runtime assets", async () => {
  await inTemp(async (temp) => {
    const snap = join(temp, "snapshot");
    const { files, packages, commit } = await exportSnapshot(ROOT, snap);
    const paths = new Set(files.map((file) => file.path));
    expect(packages.map(({ name }) => name)).toEqual(PACKAGES.map((pkg) => `@cell/${pkg}`));
    for (const required of [
      "LICENSE",
      "images/Containerfile",
      "verify-snapshot.ts",
      "packages/backends/README.md",
      "packages/contract/fixtures/sandbox-v1/exit-table.json",
      ...SECCOMP_FILES.map((name) => `packages/backends/fixtures/seccomp/${name}`),
      "packages/backends/src/linux/dependency-helper.ts",
      "packages/backends/src/linux/workspace-helper.ts",
    ]) {
      expect(paths.has(required), required).toBe(true);
    }
    for (const pkg of PACKAGES) {
      const path = `packages/${pkg}/package.json`;
      const original = await run(["git", "cat-file", "blob", `${commit}:${path}`], ROOT);
      expect(original.code).toBe(0);
      expect(await readFile(join(snap, path))).toEqual(Buffer.from(original.stdout));
    }
    for (const path of paths) {
      expect(path).not.toMatch(
        /(?:^|\/)(?:test\/|bunfig\.toml$|tsconfig\.json$|BUILD_COMMIT$)|\.test\.ts$|^packages\/(?:conformance|executor\/fixtures)\//,
      );
      if (!path.includes("/src/")) continue;
      expect(path.endsWith(".ts")).toBe(true);
      const source = await readFile(join(snap, path), "utf8");
      for (const specifier of runtimeSpecifiers(source)) {
        const asset = posix.join(posix.dirname(path), specifier);
        expect(paths.has(asset), `${path} needs ${asset}`).toBe(true);
      }
    }
  });
}, 120_000);

// Kills: failing open on oversized files or omitting either the path or content scan.
test("scans snapshot-relative paths and bytes for private data", async () => {
  await inTemp(async (temp) => {
    const encode = new TextEncoder();
    const ip = ["192", "168", "7", "3"].join(".");
    expect(scanSnapshotFile(encode.encode(ip), "example.ts")).toEqual([
      { file: "example.ts", line: 1, category: "private-network-address" },
    ]);
    const privatePath = `packages/${ip}/example.ts`;
    expect(scanSnapshotFile(encode.encode("clean"), privatePath)).toEqual([
      { file: "[redacted-path]", line: 1, category: "private-network-address" },
    ]);
    expect(scanSnapshotFile(encode.encode("sentinel"), "example.ts", ["sentinel"])).toEqual([
      { file: "example.ts", line: 1, category: "operator-literal" },
    ]);
    expect(scanSnapshotFile(new Uint8Array(MAX_SCAN_BYTES + 1), "example.ts")).toEqual([
      { file: "example.ts", line: 1, category: "scan-size-limit" },
    ]);
    const snap = join(temp, "snapshot");
    const { files } = await exportSnapshot(ROOT, snap);
    for (const { path } of files)
      expect(scanSnapshotFile(await readFile(join(snap, path)), path)).toEqual([]);
  });
}, 120_000);

async function linkDependency(modules: string, name: string, from: string): Promise<string> {
  const pkg = await realpath(dirname(Bun.resolveSync(`${name}/package.json`, from)));
  const link = join(modules, name);
  await mkdir(dirname(link), { recursive: true });
  await symlink(pkg, link);
  return pkg;
}

async function prepareConsumer(consumer: string): Promise<string> {
  const vendor = join(consumer, "vendor");
  await exportSnapshot(ROOT, vendor);
  const modules = join(consumer, "node_modules");
  await mkdir(join(modules, "@cell"), { recursive: true });
  for (const pkg of PACKAGES) {
    await symlink(join(vendor, "packages", pkg), join(modules, "@cell", pkg));
  }
  const zod = await linkDependency(modules, "zod", join(ROOT, "packages/contract"));
  const zodPackage: unknown = JSON.parse(await readFile(join(zod, "package.json"), "utf8"));
  expect(zodPackage).toHaveProperty("version", "4.6.6");

  const types = await linkDependency(modules, "@types/bun", ROOT);
  const bun = await linkDependency(modules, "bun-types", types);
  const node = await linkDependency(modules, "@types/node", bun);
  await linkDependency(modules, "undici-types", node);
  const tsc = await linkDependency(modules, "typescript", ROOT);
  const imports = PACKAGES.map((pkg) => `import * as ${pkg} from "@cell/${pkg}";`).join("\n");
  await writeFile(
    join(consumer, "index.ts"),
    `${imports}\nexport const cell = [${PACKAGES.join(", ")}];\n`,
  );
  await writeFile(
    join(consumer, "tsconfig.json"),
    JSON.stringify({
      compilerOptions: {
        module: "ESNext",
        moduleResolution: "Bundler",
        target: "ES2022",
        lib: ["ES2023"],
        types: ["bun"],
        strict: true,
        noUncheckedIndexedAccess: true,
        exactOptionalPropertyTypes: true,
        noPropertyAccessFromIndexSignature: true,
        noImplicitOverride: true,
        verbatimModuleSyntax: true,
        isolatedModules: true,
        resolveJsonModule: true,
        noEmit: true,
        skipLibCheck: false,
      },
      include: ["index.ts", "vendor/packages/**/*.ts"],
    }),
  );
  return join(tsc, "bin/tsc");
}

// Kills: exporting packages that cannot resolve or bundle as raw workspace sources.
test("a consumer can type-check and bundle all five public entry points offline", async () => {
  await inTemp(async (temp) => {
    const consumer = join(temp, "consumer");
    // The portable test uses the installed TypeScript 6.0.3, not 5.9.3, to avoid downloads.
    const tsc = await prepareConsumer(consumer);
    const typecheck = await runBun([tsc, "-p", consumer], consumer);
    expect(typecheck.code, typecheck.output).toBe(0);
    const bundle = join(temp, "out.js");
    const build = await runBun(
      ["build", join(consumer, "index.ts"), "--target=bun", "--outfile", bundle],
      consumer,
    );
    // A successful build proves static resolvability only. D25b tracks runtime helper lookup.
    expect(build.code, build.output).toBe(0);
    expect(await readFile(bundle, "utf8")).toContain(
      'new URL("./dependency-helper.ts", import.meta.url)',
    );
  });
}, 120_000);

const CHECK = join(ROOT, "scripts/snapshot-check.ts");

// Rewrites the manifest so it agrees with the edited tree, as a hand edit would.
async function reseal(
  snap: string,
  manifest: SnapshotManifest,
  paths: readonly string[],
): Promise<string> {
  const files: SnapshotFile[] = [];
  for (const path of [...paths].sort(comparePaths)) {
    const bytes = await readFile(join(snap, path));
    files.push({ path, sha256: sha256(bytes), size: bytes.byteLength });
  }
  const digest = treeDigest(files);
  const resealed = { ...manifest, files, treeDigest: digest };
  await writeFile(join(snap, MANIFEST), JSON.stringify(resealed, null, 2) + "\n");
  expect(await verifySnapshot(snap)).toEqual({ code: 0, lines: [`treeDigest ${digest}`] });
  return digest;
}

// Kills: reporting drift on a fresh export, following vendored dependency links, or skipping the CLI.
test("reproduce reports an identical tree for a fresh export of the recorded commit", async () => {
  await inTemp(async (temp) => {
    const repo = join(temp, "source");
    const commit = await seedFixture(repo, "FROM scratch\n");
    const snap = join(temp, "snapshot");
    const exported = await runBun(
      [join(ROOT, COMMAND), "export", "--out", snap, "--commit", commit],
      repo,
    );
    expect(exported.code, exported.output).toBe(0);
    const { treeDigest: digest } = await exportSnapshot(repo, join(temp, "pin"), commit);
    const identical = [`identical ${commit} treeDigest ${digest}`];
    await symlink(join(snap, "packages/contract"), join(snap, "packages/sdk/node_modules"));
    expect(await reproduceSnapshot(repo, snap)).toEqual({ code: 0, lines: identical });
    expect(await runBun([CHECK, "reproduce", snap], repo)).toEqual({
      code: 0,
      output: `${identical.join("")}\n`,
    });
    expect((await readdir(temp)).sort()).toEqual(["pin", "snapshot", "source"]);
  });
}, 120_000);

// Kills: trusting a self-consistent manifest, or comparing manifests instead of file bytes.
test("reproduce fails on a hand edit that verify accepts after resealing", async () => {
  await inTemp(async (temp) => {
    const repo = join(temp, "source");
    const commit = await seedFixture(repo, "FROM scratch\n");
    const snap = join(temp, "snapshot");
    const manifest = await exportSnapshot(repo, snap, commit);
    await writeFile(join(snap, "LICENSE"), "edited by hand\n");
    const forged = await reseal(
      snap,
      manifest,
      manifest.files.map(({ path }) => path),
    );
    const lines = [
      "modified LICENSE",
      "modified cell-snapshot.json",
      `treeDigest ${forged} differs from reproduced ${manifest.treeDigest}`,
    ];
    expect(await reproduceSnapshot(repo, snap)).toEqual({ code: 1, lines });
    expect(await runBun([CHECK, "reproduce", snap], repo)).toEqual({
      code: 1,
      output: lines.map((line) => `${line}\n`).join(""),
    });
  });
}, 120_000);

// Kills: comparing only the files the vendored manifest lists, in either direction.
test("reproduce fails on an added file and on a removed file", async () => {
  await inTemp(async (temp) => {
    const repo = join(temp, "source");
    const commit = await seedFixture(repo, "FROM scratch\n");
    const added = join(temp, "added");
    const manifest = await exportSnapshot(repo, added, commit);
    const paths = manifest.files.map(({ path }) => path);
    const extra = "packages/sdk/src/extra.ts";
    await writeFile(join(added, extra), "export const extra = 1;\n");
    const addedDigest = await reseal(added, manifest, [...paths, extra]);
    expect(await reproduceSnapshot(repo, added)).toEqual({
      code: 1,
      lines: [
        "modified cell-snapshot.json",
        `added ${extra}`,
        `treeDigest ${addedDigest} differs from reproduced ${manifest.treeDigest}`,
      ],
    });

    const removed = join(temp, "removed");
    await exportSnapshot(repo, removed, commit);
    await rm(join(removed, "packages/node/src/index.ts"));
    const removedDigest = await reseal(
      removed,
      manifest,
      paths.filter((path) => path !== "packages/node/src/index.ts"),
    );
    expect(await reproduceSnapshot(repo, removed)).toEqual({
      code: 1,
      lines: [
        "modified cell-snapshot.json",
        "removed packages/node/src/index.ts",
        `treeDigest ${removedDigest} differs from reproduced ${manifest.treeDigest}`,
      ],
    });
  });
}, 120_000);

// Kills: reproducing from an unvalidated manifest or a commit the checkout does not have, or
// reporting a failed export of the recorded commit with the drift exit code.
test("reproduce refuses a missing manifest, an unknown commit and an unexportable commit", async () => {
  await inTemp(async (temp) => {
    const repo = join(temp, "source");
    const commit = await seedFixture(repo, "FROM scratch\n");
    const empty = join(temp, "empty");
    await mkdir(empty);
    expect(await runBun([CHECK, "reproduce", empty], repo)).toEqual({
      code: 2,
      output: "missing or invalid snapshot manifest\n",
    });
    const snap = join(temp, "snapshot");
    const manifest = await exportSnapshot(repo, snap, commit);
    const unknown = { ...manifest, commit: "0".repeat(40) };
    await writeFile(join(snap, MANIFEST), JSON.stringify(unknown, null, 2) + "\n");
    expect(await runBun([CHECK, "reproduce", snap], repo)).toEqual({
      code: 2,
      output: "invalid source commit\n",
    });
    await writeFile(join(snap, MANIFEST), JSON.stringify(manifest, null, 2) + "\n");
    await writeFile(join(repo, ".private-identifiers"), "snapshot-marker\n");
    const lines = [`cannot export ${commit} with this checkout`, "LICENSE:1 operator-literal"];
    expect(await reproduceSnapshot(repo, snap)).toEqual({ code: 3, lines });
    expect(await runBun([CHECK, "reproduce", snap], repo)).toEqual({
      code: 3,
      output: lines.map((line) => `${line}\n`).join(""),
    });
  });
}, 120_000);

async function addCommits(repo: string, label: string, count: number): Promise<string> {
  let head = "";
  for (let i = 1; i <= count; i += 1) {
    await fixtureFile(repo, "LICENSE", `${label} ${String(i)}\n`);
    head = await commitFixture(repo, `${label} ${String(i)}`);
  }
  return head;
}

// Kills: counting from the wrong end, ignoring the ref, dropping the date, or a nonzero count at head.
test("staleness counts commits behind and ahead of a ref in text and JSON", async () => {
  await inTemp(async (temp) => {
    const repo = join(temp, "source");
    const base = await seedFixture(repo, "FROM scratch\n");
    const current = join(temp, "current");
    await exportSnapshot(repo, current, base);
    const committedAt = await fixtureGit(repo, "log", "-1", "--format=%cI", base);
    const fresh = await snapshotStaleness(repo, current);
    expect(fresh).toEqual({
      schema: "cell-snapshot-staleness/v1",
      commit: base,
      committedAt,
      ref: "HEAD",
      refCommit: base,
      behind: 0,
      ahead: 0,
    });

    await fixtureGit(repo, "checkout", "--quiet", "-b", "side");
    const side = await addCommits(repo, "side", 1);
    await fixtureGit(repo, "checkout", "--quiet", "main");
    const head = await addCommits(repo, "main", 3);
    const stale = join(temp, "stale");
    await exportSnapshot(repo, stale, side);
    const sideAt = await fixtureGit(repo, "log", "-1", "--format=%cI", side);
    const report: StalenessReport = {
      schema: "cell-snapshot-staleness/v1",
      commit: side,
      committedAt: sideAt,
      ref: "main",
      refCommit: head,
      behind: 3,
      ahead: 1,
    };
    expect(await snapshotStaleness(repo, stale, "main")).toEqual(report);
    expect(await runBun([CHECK, "staleness", stale, "--ref", "main", "--json"], repo)).toEqual({
      code: 0,
      output: `${JSON.stringify(report, null, 2)}\n`,
    });
    expect(await runBun([CHECK, "staleness", current], repo)).toEqual({
      code: 0,
      output: `snapshot ${base} committed ${committedAt}\nbehind 3, ahead 0 of HEAD at ${head}\n`,
    });
  });
}, 120_000);

// Kills: accepting unknown flags, a missing directory, or an option-shaped ref.
test("snapshot checks reject malformed arguments as usage errors", async () => {
  await inTemp(async (temp) => {
    for (const argv of [
      [],
      ["reproduce"],
      ["reproduce", temp, "--json"],
      ["staleness"],
      ["staleness", temp, "--ref"],
      ["staleness", temp, "--ref", "--all"],
      ["staleness", temp, "--json", "--json"],
      ["compare", temp],
    ]) {
      const result = await runBun([CHECK, ...argv], ROOT);
      expect(result.code, argv.join(" ")).toBe(2);
      expect(result.output).toStartWith("usage: snapshot-check.ts");
    }
  });
});
