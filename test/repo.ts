import { join, resolve } from "node:path";

import { gitLines } from "../scripts/run.js";

export const ROOT = resolve(import.meta.dir, "..");

/** Tracked plus untracked-but-not-ignored files, so a new file is checked before it is committed. */
export async function repoFiles(...pathspecs: string[]): Promise<string[]> {
  const args = ["ls-files", "--cached", "--others", "--exclude-standard", "--", ...pathspecs];
  const files = await gitLines(args, ROOT);
  const present = await Promise.all(
    files.map(async (file) => await Bun.file(join(ROOT, file)).exists()),
  );
  return files.filter((_, index) => present[index] === true).sort();
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export async function readJson(path: string): Promise<Record<string, unknown>> {
  const parsed: unknown = await Bun.file(join(ROOT, path)).json();
  if (!isRecord(parsed)) {
    throw new Error(`${path} is not a JSON object`);
  }
  return parsed;
}

export interface EslintScope {
  readonly layers: Readonly<Record<string, readonly string[]>>;
  readonly parserProjects: readonly string[];
  readonly sourceGlobs: readonly string[];
}

function stringArray(value: unknown, what: string): string[] {
  if (!Array.isArray(value) || !value.every((item) => typeof item === "string")) {
    throw new Error(`eslint.config.mjs: ${what} must be a string array`);
  }
  return value;
}

/** The scope constants eslint.config.mjs exports, validated at runtime. */
export async function eslintScope(): Promise<EslintScope> {
  const mod: unknown = await import(join(ROOT, "eslint.config.mjs"));
  if (!isRecord(mod) || !isRecord(mod["LAYERS"])) {
    throw new Error("eslint.config.mjs must export LAYERS");
  }
  const layers: Record<string, string[]> = {};
  for (const [pkg, deps] of Object.entries(mod["LAYERS"])) {
    layers[pkg] = stringArray(deps, `LAYERS.${pkg}`);
  }
  return {
    layers,
    parserProjects: stringArray(mod["PARSER_PROJECTS"], "PARSER_PROJECTS"),
    sourceGlobs: stringArray(mod["SOURCE_GLOBS"], "SOURCE_GLOBS"),
  };
}
