import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { readSnapshotContent } from "../scripts/export-snapshot.js";
import { run } from "../scripts/run.js";
import { compareOptions, compareSnapshots, formatImpact } from "../scripts/snapshot-impact.js";

const ROOT = join(import.meta.dir, "..");
const COMMAND = join(ROOT, "scripts/snapshot-impact.ts");
const PACKAGES = ["backends", "contract", "executor", "node", "sdk"];
const WORKSPACE = "workspace:*";
const DEPENDENCIES: Record<string, Record<string, string>> = {
  backends: { "@cell/contract": WORKSPACE, "@cell/executor": WORKSPACE },
  contract: { zod: "4.6.6" },
  executor: { "@cell/contract": WORKSPACE },
  node: { "@cell/backends": WORKSPACE, "@cell/contract": WORKSPACE, "@cell/executor": WORKSPACE },
  sdk: { "@cell/contract": WORKSPACE },
};

async function inTemp(check: (temp: string) => Promise<void>): Promise<void> {
  const temp = await mkdtemp(join(tmpdir(), "cell-impact-"));
  try {
    await check(temp);
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}

async function git(repo: string, ...args: string[]): Promise<string> {
  const { code, stdout } = await run(["git", ...args], repo);
  expect(code, args.join(" ")).toBe(0);
  return stdout.trim();
}

async function put(repo: string, path: string, content: string): Promise<void> {
  const absolute = join(repo, path);
  await mkdir(dirname(absolute), { recursive: true });
  await writeFile(absolute, content);
}

function manifestText(pkg: string, patch: Record<string, unknown> = {}): string {
  return JSON.stringify({
    name: `@cell/${pkg}`,
    version: "0.0.0",
    exports: { ".": "./src/index.ts" },
    dependencies: DEPENDENCIES[pkg],
    ...patch,
  });
}

async function commitAll(repo: string, message: string): Promise<string> {
  await git(repo, "add", "-A");
  await git(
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
  return await git(repo, "rev-parse", "HEAD");
}

async function baseFixture(repo: string): Promise<string> {
  await mkdir(repo);
  await git(repo, "init", "--quiet");
  await put(repo, "package.json", '{"packageManager":"bun@1.4.3"}');
  await put(repo, "LICENSE", "license one\n");
  await put(repo, "images/Containerfile", "FROM scratch\n");
  await put(repo, "scripts/export-snapshot-verify.ts", "export {};\n");
  await put(repo, "packages/contract/fixtures/sandbox-v1/exit-table.json", '{"ok":0}');
  for (const name of ["LICENSE.Apache-2.0", "NOTICE", "check-build.json", "terminal.json"])
    await put(repo, `packages/backends/fixtures/seccomp/${name}`, "{}");
  for (const pkg of PACKAGES) {
    await put(repo, `packages/${pkg}/package.json`, manifestText(pkg));
    await put(repo, `packages/${pkg}/src/index.ts`, `export const ${pkg} = 1;\n`);
  }
  await put(repo, "packages/executor/README.md", "# executor\n");
  await put(repo, "packages/backends/src/linux/old.ts", "export const old = 1;\n");
  return await commitAll(repo, "base");
}

async function headFixture(repo: string): Promise<string> {
  await put(repo, "packages/contract/src/index.ts", "export const contract = 2;\n");
  await put(repo, "packages/contract/src/index.test.ts", "// not in the closure\n");
  await put(repo, "packages/contract/fixtures/sandbox-v1/exit-table.json", '{"ok":1}');
  await put(repo, "packages/executor/README.md", "# executor v2\n");
  await rm(join(repo, "packages/backends/src/linux/old.ts"));
  await put(
    repo,
    "packages/backends/package.json",
    manifestText("backends", { exports: { ".": "./src/index.ts", "./extra": "./src/extra.ts" } }),
  );
  await put(repo, "packages/sdk/package.json", manifestText("sdk", { version: "0.0.1" }));
  await put(repo, "packages/sdk/src/new.ts", "export const added = 1;\n");
  await put(repo, "LICENSE", "license two\n");
  return await commitAll(repo, "head");
}

async function runBun(
  argv: readonly string[],
  cwd: string,
): Promise<{ code: number; output: string }> {
  const proc = Bun.spawn([process.execPath, "--no-env-file", ...argv], {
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

// Kills: classifying by file count instead of path kind, dropping package attribution,
// skipping dependent propagation, or reordering the stable text format.
test("classifies a commit pair by package and path in a stable format", async () => {
  await inTemp(async (temp) => {
    const repo = join(temp, "source");
    const base = await baseFixture(repo);
    const head = await headFixture(repo);
    const [before, after] = await Promise.all([
      readSnapshotContent(repo, base),
      readSnapshotContent(repo, head),
    ]);
    const report = compareSnapshots(before, after);
    expect(report.impact).toBe("review");
    expect(report.scopes.map(({ name, impact }) => [name, impact])).toEqual([
      ["@cell/backends", "review"],
      ["@cell/contract", "review"],
      ["@cell/executor", "docs"],
      ["@cell/node", "none"],
      ["@cell/sdk", "runtime"],
      ["root", "docs"],
    ]);
    const expected = [
      `base ${base} ${before.manifest.treeDigest}`,
      `head ${head} ${after.manifest.treeDigest}`,
      "impact review",
      "scope @cell/backends review via @cell/contract",
      "  manifest exports",
      "  modified manifest review packages/backends/package.json",
      "  removed source review packages/backends/src/linux/old.ts",
      "scope @cell/contract review",
      "  modified fixture review packages/contract/fixtures/sandbox-v1/exit-table.json",
      "  modified source runtime packages/contract/src/index.ts",
      "scope @cell/executor docs via @cell/contract",
      "  modified readme docs packages/executor/README.md",
      "scope @cell/node none via @cell/backends,@cell/contract",
      "scope @cell/sdk runtime via @cell/contract",
      "  version 0.0.0 -> 0.0.1",
      "  manifest version",
      "  modified manifest runtime packages/sdk/package.json",
      "  added source runtime packages/sdk/src/new.ts",
      "scope root docs",
      "  modified license docs LICENSE",
      "",
    ].join("\n");
    expect(formatImpact(report)).toBe(expected);

    const refsBefore = await git(repo, "for-each-ref");
    const text = await runBun([COMMAND, "compare", base, head], repo);
    expect(text).toEqual({ code: 0, output: expected });
    const json = await runBun([COMMAND, "compare", head, base, "--json"], repo);
    expect(json.code, json.output).toBe(0);
    expect(JSON.parse(json.output)).toEqual(
      JSON.parse(JSON.stringify(compareSnapshots(after, before))),
    );
    expect(await git(repo, "for-each-ref")).toBe(refsBefore);
    expect(await git(repo, "tag", "--list")).toBe("");
    expect(await git(repo, "status", "--porcelain")).toBe("");
  });
}, 120_000);

// Kills: reporting a change for commits whose closures match, or counting test-only commits.
test("reports no impact when the closure is unchanged", async () => {
  await inTemp(async (temp) => {
    const repo = join(temp, "source");
    const base = await baseFixture(repo);
    await put(repo, "packages/node/src/index.test.ts", "// outside the closure\n");
    await put(repo, "README.md", "outside the closure\n");
    const head = await commitAll(repo, "outside");
    const report = compareSnapshots(
      await readSnapshotContent(repo, base),
      await readSnapshotContent(repo, head),
    );
    expect(report.impact).toBe("none");
    expect(report.base.treeDigest).toBe(report.head.treeDigest);
    expect(report.scopes.flatMap(({ paths }) => paths)).toEqual([]);
    const output = formatImpact(report).split("\n");
    expect(output.slice(2)).toEqual([
      "impact none",
      "scope @cell/backends none",
      "scope @cell/contract none",
      "scope @cell/executor none",
      "scope @cell/node none",
      "scope @cell/sdk none",
      "scope root none",
      "",
    ]);
  });
}, 120_000);

// Kills: treating a non-version manifest change as harmless, flagging a whitespace-only manifest
// edit, or dropping root-level files from the report.
test("escalates manifest changes beyond the version", async () => {
  await inTemp(async (temp) => {
    const repo = join(temp, "source");
    const base = await baseFixture(repo);
    await put(repo, "packages/node/package.json", manifestText("node", { name: "@cell/other" }));
    await put(
      repo,
      "packages/sdk/package.json",
      manifestText("sdk", {
        dependencies: { "@cell/contract": WORKSPACE, "@cell/executor": WORKSPACE },
      }),
    );
    await put(repo, "packages/executor/package.json", `${manifestText("executor")}\n\n`);
    await put(repo, "images/Containerfile", "FROM scratch\n# changed\n");
    await put(repo, "scripts/export-snapshot-verify.ts", "export const changed = 1;\n");
    const head = await commitAll(repo, "manifests");
    const report = compareSnapshots(
      await readSnapshotContent(repo, base),
      await readSnapshotContent(repo, head),
    );
    const impacts = Object.fromEntries(report.scopes.map(({ name, impact }) => [name, impact]));
    expect(impacts).toEqual({
      "@cell/backends": "none",
      "@cell/contract": "none",
      "@cell/executor": "docs",
      "@cell/node": "review",
      "@cell/sdk": "review",
      root: "review",
    });
    const root = report.scopes.find(({ name }) => name === "root");
    expect(root?.paths.map(({ path, kind, impact }) => [path, kind, impact])).toEqual([
      ["images/Containerfile", "image", "review"],
      ["verify-snapshot.ts", "verifier", "runtime"],
    ]);
    expect(report.scopes.find(({ name }) => name === "@cell/node")?.manifestFields).toEqual([
      "name",
    ]);
  });
}, 120_000);

// Kills: accepting branch names, uppercase or extra arguments, or exiting 0 on an unknown commit.
test("refuses malformed arguments and unknown commits", async () => {
  await inTemp(async (temp) => {
    const repo = join(temp, "source");
    const base = await baseFixture(repo);
    const usage = "usage: snapshot-impact.ts compare <base-sha> <head-sha> [--json]\n";
    const bad = [
      ["compare"],
      ["compare", base],
      ["compare", base, "HEAD"],
      ["compare", base, base.toUpperCase()],
      ["compare", base, base, base],
      ["compare", base, base, "--json", "--json"],
      ["diff", base, base],
    ];
    for (const args of bad) {
      expect(await runBun([COMMAND, ...args], repo), args.join(" ")).toEqual({
        code: 2,
        output: usage,
      });
    }
    const unknown = await runBun([COMMAND, "compare", base, "0".repeat(40)], repo);
    expect(unknown).toEqual({ code: 2, output: "invalid source commit\n" });
  });
}, 120_000);

// Kills: dropping the lowercase 40-hex check or the single --json flag from option parsing.
test("parses compare options strictly", () => {
  const a = "a".repeat(40);
  const b = "b".repeat(40);
  expect(compareOptions([a, b])).toEqual({ base: a, head: b, json: false });
  expect(compareOptions(["--json", a, b])).toEqual({ base: a, head: b, json: true });
  expect(compareOptions([a, b, "--json"])).toEqual({ base: a, head: b, json: true });
  expect(compareOptions([a, "A".repeat(40)])).toBeUndefined();
  expect(compareOptions([a, "b".repeat(39)])).toBeUndefined();
  expect(compareOptions([a, b, "--json", "--json"])).toBeUndefined();
  expect(compareOptions([a, b, "--quiet"])).toBeUndefined();
});

// Kills: using order-insensitive equality inside either resolution field or treating every
// manifest object as order-sensitive.
test.each([
  ["exports", "."],
  ["imports", "#entry"],
])("flags a nested condition order change in %s for review", async (field, key) => {
  await inTemp(async (temp) => {
    const repo = join(temp, "source");
    await baseFixture(repo);
    const setManifest = async (
      conditions: Record<string, string>,
      dependencies: Record<string, string>,
    ): Promise<void> => {
      await put(
        repo,
        "packages/sdk/package.json",
        manifestText("sdk", { [field]: { [key]: [{ node: conditions }] }, dependencies }),
      );
    };
    const types = "./src/types.ts";
    const runtime = "./src/index.ts";
    await setManifest({ default: runtime, types }, { first: "1.0.0", second: "2.0.0" });
    const base = await commitAll(repo, "default first");
    await setManifest({ types, default: runtime }, { second: "2.0.0", first: "1.0.0" });
    const head = await commitAll(repo, "types first");
    const before = await readSnapshotContent(repo, base);
    const after = await readSnapshotContent(repo, head);
    const report = compareSnapshots(before, after);
    expect(report.impact).toBe("review");
    expect(report.scopes.find(({ name }) => name === "@cell/sdk")).toMatchObject({
      impact: "review",
      manifestFields: [field],
    });
  });
});

// Kills: following only regular dependencies or dropping either peer or optional edges.
test.each(["peerDependencies", "optionalDependencies"])(
  "includes %s in via hints",
  async (field) => {
    await inTemp(async (temp) => {
      const repo = join(temp, "source");
      await baseFixture(repo);
      await put(
        repo,
        "packages/sdk/package.json",
        manifestText("sdk", { dependencies: {}, [field]: { "@cell/contract": WORKSPACE } }),
      );
      const base = await commitAll(repo, "declare dependency");
      await put(repo, "packages/contract/src/index.ts", "export const contract = 2;\n");
      const head = await commitAll(repo, "change dependency source");
      const before = await readSnapshotContent(repo, base);
      const after = await readSnapshotContent(repo, head);
      const report = compareSnapshots(before, after);
      expect(report.scopes.find(({ name }) => name === "@cell/sdk")).toMatchObject({
        impact: "none",
        dependsOnChanged: ["@cell/contract"],
        paths: [],
      });
      expect(formatImpact(report)).toContain("scope @cell/sdk none via @cell/contract\n");
    });
  },
);

// Kills: merging edges before traversal, using only one pin, or following only direct edges.
test("only reports via chains that exist in at least one pin", async () => {
  await inTemp(async (temp) => {
    const repo = join(temp, "source");
    await baseFixture(repo);
    const executorOnly = { dependencies: { "@cell/executor": WORKSPACE } };
    await put(repo, "packages/backends/package.json", manifestText("backends", executorOnly));
    await put(repo, "packages/sdk/package.json", manifestText("sdk", { dependencies: {} }));
    const base = await commitAll(repo, "before dependency changes");
    await put(repo, "packages/sdk/package.json", manifestText("sdk", executorOnly));
    await put(
      repo,
      "packages/executor/package.json",
      manifestText("executor", { dependencies: {} }),
    );
    await put(repo, "packages/contract/src/index.ts", "export const contract = 2;\n");
    const head = await commitAll(repo, "move dependency edges");
    const report = compareSnapshots(
      await readSnapshotContent(repo, base),
      await readSnapshotContent(repo, head),
    );
    expect(report.scopes.find(({ name }) => name === "@cell/sdk")?.dependsOnChanged).toEqual([
      "@cell/executor",
    ]);
    expect(report.scopes.find(({ name }) => name === "@cell/backends")?.dependsOnChanged).toEqual([
      "@cell/contract",
      "@cell/executor",
    ]);
    expect(formatImpact(report)).toContain("scope @cell/sdk review via @cell/executor\n");
  });
});

// Kills: emitting raw C0, DEL, or C1 characters in text, or escaping the underlying JSON path.
test("escapes control characters in text paths without changing JSON paths", async () => {
  await inTemp(async (temp) => {
    const repo = join(temp, "source");
    const base = await baseFixture(repo);
    const path = "packages/sdk/src/control-\u0001\t\u001b\u001f\u007f\u0080\u009f.ts";
    await put(repo, path, "export const added = 1;\n");
    const head = await commitAll(repo, "add source with control characters in its path");
    const json = await runBun([COMMAND, "compare", base, head, "--json"], repo);
    expect(json.code, json.output).toBe(0);
    expect(json.output).toContain(`"path": ${JSON.stringify(path)}`);
    const text = await runBun([COMMAND, "compare", base, head], repo);
    expect(text.code).toBe(0);
    expect(text.output).toContain(
      "  added source runtime packages/sdk/src/control-\\x01\\x09\\x1b\\x1f\\x7f\\x80\\x9f.ts\n",
    );
    expect(text.output).not.toContain(path);
  });
});

// Kills: replacing the full-source content diff with a diffstat or schema-only diff, or omitting fixtures.
test("the contract checklist includes content diffs for source and fixtures", async () => {
  const guide = await Bun.file(join(ROOT, "docs/embedding.md")).text();
  const checklist = guide.split("### Checking the contract effect\n")[1]?.split("\n### ")[0];
  const lines = checklist?.split("\n");
  expect(lines).toContain("git --no-pager diff <base-sha> <head-sha> -- packages/contract/src");
  expect(lines).toContain(
    "git --no-pager diff <base-sha> <head-sha> -- packages/contract/fixtures",
  );
});

// Kills: scanning only raw manifest bytes, skipping a report value, or redacting in only one format.
test("redacts decoded manifest values and pins in both formats", async () => {
  await inTemp(async (temp) => {
    const repo = join(temp, "source");
    const base = await baseFixture(repo);
    const manifest = manifestText("sdk", {
      version: "1.0.0+impact-sentinel",
      impactField: true,
    }).replaceAll("impact", "\\u0069mpact");
    await put(repo, "packages/sdk/package.json", manifest);
    const head = await commitAll(repo, "escaped manifest values");
    const before = await readSnapshotContent(repo, base);
    const after = await readSnapshotContent(repo, head);
    const { treeDigest } = after.manifest;
    const literals = ["impact-sentinel", "impactField", base, treeDigest];
    await writeFile(join(repo, ".private-identifiers"), `${literals.join("\n")}\n`);
    const text = await runBun([COMMAND, "compare", base, head], repo);
    const json = await runBun([COMMAND, "compare", base, head, "--json"], repo);
    for (const result of [text, json]) {
      expect(result.code, result.output).toBe(0);
      for (const value of literals) {
        expect(result.output).not.toContain(value);
      }
    }
    expect(text.output).toContain("  version 0.0.0 -> [redacted]\n");
    expect(text.output).toContain("  manifest [redacted],version\n");
    const report = compareSnapshots(before, after, literals);
    expect(report.base.commit).toBe("[redacted]");
    expect(report.head.treeDigest).toBe("[redacted]");
    expect(report.scopes.find(({ name }) => name === "@cell/sdk")).toMatchObject({
      versionChange: { base: "0.0.0", head: "[redacted]" },
      manifestFields: ["[redacted]", "version"],
    });
    expect(JSON.parse(json.output)).toEqual(report);
  });
});

// Kills: scanning only the head pin or skipping the exporter's selected-file content checks.
test("refuses a selected blob with the same diagnostic as export", async () => {
  await inTemp(async (temp) => {
    const repo = join(temp, "source");
    const base = await baseFixture(repo);
    await put(repo, "packages/sdk/src/index.ts", 'export const sdk = "impact-sentinel";\n');
    const head = await commitAll(repo, "selected source");
    await writeFile(join(repo, ".private-identifiers"), "impact-sentinel\n");
    const exported = await runBun(
      [
        join(ROOT, "scripts/export-snapshot.ts"),
        "export",
        "--out",
        join(temp, "out"),
        "--commit",
        head,
      ],
      repo,
    );
    expect(exported).toEqual({ code: 1, output: "packages/sdk/src/index.ts:1 operator-literal\n" });
    expect(await runBun([COMMAND, "compare", base, head], repo)).toEqual(exported);
    expect(await runBun([COMMAND, "compare", head, base, "--json"], repo)).toEqual(exported);
  });
});

// Kills: exposing a denied filename in a comparison diagnostic or a report built from loaded data.
test("redacts denied paths in diagnostics and report data", async () => {
  await inTemp(async (temp) => {
    const repo = join(temp, "source");
    const base = await baseFixture(repo);
    await put(repo, "packages/sdk/src/sentinel-name.ts", "export const added = 1;\n");
    const head = await commitAll(repo, "selected filename");
    const before = await readSnapshotContent(repo, base);
    const after = await readSnapshotContent(repo, head);
    const report = compareSnapshots(before, after, ["sentinel-name"]);
    expect(report.scopes.flatMap(({ paths }) => paths.map(({ path }) => path))).toEqual([
      "[redacted-path]",
    ]);
    await writeFile(join(repo, ".private-identifiers"), "sentinel-name\n");
    expect(await runBun([COMMAND, "compare", base, head], repo)).toEqual({
      code: 1,
      output: "[redacted-path]:1 operator-literal\n",
    });
  });
});
