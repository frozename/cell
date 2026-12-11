import { expect, test } from "bun:test";
import { ESLint } from "eslint";
import { dirname, join, relative } from "node:path";
import ts from "typescript";

import { eslintScope, readJson, repoFiles, ROOT } from "./repo.js";

function projectMembers(configPath: string): string[] {
  const read = ts.readConfigFile(configPath, (path) => ts.sys.readFile(path));
  if (read.error !== undefined) {
    throw new Error(ts.flattenDiagnosticMessageText(read.error.messageText, "\n"));
  }
  const parsed = ts.parseJsonConfigFileContent(read.config, ts.sys, dirname(configPath));
  return parsed.fileNames.map((file) => relative(ROOT, file));
}

async function expandProjects(patterns: readonly string[]): Promise<string[]> {
  const found: string[] = [];
  for (const pattern of patterns) {
    const glob = new Bun.Glob(pattern.replace(/^\.\//, ""));
    found.push(...(await Array.fromAsync(glob.scan({ cwd: ROOT, onlyFiles: true }))));
  }
  return found.sort();
}

// Kills: a TypeScript file linted without type information, or type-checked but never linted.
test("eslint lints exactly the files the parser projects cover, each in one project", async () => {
  const { parserProjects, sourceGlobs } = await eslintScope();
  const membership = new Map<string, string[]>();
  for (const project of await expandProjects(parserProjects)) {
    for (const file of projectMembers(join(ROOT, project))) {
      membership.set(file, [...(membership.get(file) ?? []), project]);
    }
  }
  const globs = sourceGlobs.map((pattern) => new Bun.Glob(pattern));
  for (const file of await repoFiles("*.ts")) {
    const linted = globs.some((glob) => glob.match(file));
    const projects = membership.get(file)?.length ?? 0;
    expect({ file, linted, projects }).toEqual({ file, linted: true, projects: 1 });
  }
});

// Every JavaScript or TypeScript extension, including declaration files.
const SCRIPT_FILE = /\.(?:[cm]?[jt]s|[jt]sx)$/;
const DECLARATION_FILE = /\.d\.[cm]?ts$/;
const ROOT_CONFIG_MODULES = new Set(["eslint.config.mjs", "prettier.config.mjs"]);

/** Script files outside the plain `.ts` sources and the two root config modules. */
export function foreignSources(files: readonly string[]): string[] {
  return files.filter(
    (file) =>
      SCRIPT_FILE.test(file) &&
      !file.split("/").includes("node_modules") &&
      (DECLARATION_FILE.test(file) || !file.endsWith(".ts")) &&
      !ROOT_CONFIG_MODULES.has(file),
  );
}

// Kills: the foreign-source filter letting a .tsx, .mts, .cts, .js, .cjs, .jsx, stray .mjs or .d.ts through.
test("the foreign-source filter flags every non-.ts source type", () => {
  const foreign = [
    "packages/sdk/src/a.tsx",
    "packages/sdk/src/a.mts",
    "packages/sdk/src/a.cts",
    "packages/sdk/src/a.js",
    "packages/sdk/src/a.cjs",
    "packages/sdk/src/a.jsx",
    "packages/sdk/src/a.mjs",
    "scripts/a.mjs",
    "packages/sdk/src/a.d.ts",
    "a.d.mts",
  ];
  const allowed = [
    "packages/sdk/src/a.ts",
    "eslint.config.mjs",
    "prettier.config.mjs",
    "node_modules/x/a.js",
    "packages/sdk/node_modules/x/a.cjs",
    "README.md",
  ];
  expect(foreignSources([...foreign, ...allowed])).toEqual(foreign);
});

// The source trees, scanned on disk including ignored files: an emitted .js or
// .d.ts next to a source is gitignored but would shadow the .ts it came from.
const SOURCE_TREES = [
  "examples/**/*",
  "packages/*/src/**/*",
  "packages/*/test/**/*",
  "scripts/**/*",
  "test/**/*",
];

async function sourceTreeFiles(): Promise<string[]> {
  const found: string[] = [];
  for (const pattern of SOURCE_TREES) {
    const glob = new Bun.Glob(pattern);
    found.push(...(await Array.fromAsync(glob.scan({ cwd: ROOT, dot: true, onlyFiles: true }))));
  }
  return found;
}

// Kills: a non-.ts source (tracked, untracked, or an ignored emit in a source tree) that lint and the parser projects silently skip.
test("every source file is plain TypeScript, except the two root config modules", async () => {
  const files = [...new Set([...(await repoFiles()), ...(await sourceTreeFiles())])].sort();
  expect(foreignSources(files)).toEqual([]);
});

// Kills: a source glob, parser-project include or allowJs widened or narrowed so a source type escapes lint or typecheck.
test("the lint globs and the parser projects name only .ts sources", async () => {
  const { parserProjects, sourceGlobs } = await eslintScope();
  for (const glob of sourceGlobs) {
    expect({ glob, ts: glob.endsWith("/**/*.ts") }).toEqual({ glob, ts: true });
  }
  const base = await readJson("tsconfig.base.json");
  expect(base["compilerOptions"]).toMatchObject({ allowJs: false });
  for (const project of await expandProjects(parserProjects)) {
    const config = await readJson(project);
    const include: unknown = config["include"];
    expect({ project, include: Array.isArray(include) }).toEqual({ project, include: true });
    for (const pattern of include as unknown[]) {
      const tsOnly = typeof pattern === "string" && pattern.endsWith("/**/*.ts");
      expect({ project, pattern, ts: tsOnly }).toEqual({
        project,
        pattern,
        ts: true,
      });
    }
  }
  const eslint = new ESLint({ cwd: ROOT });
  for (const file of await repoFiles("*.ts", "*.mjs")) {
    expect({ file, ignored: await eslint.isPathIgnored(join(ROOT, file)) }).toEqual({
      file,
      ignored: false,
    });
  }
});
