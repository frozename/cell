import { expect, test } from "bun:test";
import { readdirSync } from "node:fs";
import { join } from "node:path";

import { eslintScope, isRecord, readJson, repoFiles, ROOT } from "./repo.js";

const RANGE = /^[\^~]|[<>*x]|\|\|/;

function packageDirs(): string[] {
  return readdirSync(join(ROOT, "packages"), { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
}

function deps(manifest: Record<string, unknown>, field: string): Record<string, string> {
  const value = manifest[field];
  if (value === undefined) {
    return {};
  }
  if (!isRecord(value)) {
    throw new Error(`${field} must be an object`);
  }
  const out: Record<string, string> = {};
  for (const [name, version] of Object.entries(value)) {
    out[name] = String(version);
  }
  return out;
}

const DEP_FIELDS = [
  "dependencies",
  "devDependencies",
  "peerDependencies",
  "optionalDependencies",
] as const;

/** Every @cell/* package a manifest names, in any dependency field, with its version. */
function internalDeps(manifest: Record<string, unknown>): [string, string][] {
  return DEP_FIELDS.flatMap((field) =>
    Object.entries(deps(manifest, field))
      .filter(([name]) => name.startsWith("@cell/"))
      .map(([name, version]): [string, string] => [name.slice("@cell/".length), version]),
  );
}

function internalNames(manifest: Record<string, unknown>): string[] {
  return [...new Set(internalDeps(manifest).map(([name]) => name))].sort();
}

// Kills: a package added without a layer rule, or a layer rule for a deleted package.
test("every package has exactly one layer entry", async () => {
  const { layers } = await eslintScope();
  expect(Object.keys(layers).sort()).toEqual(packageDirs());
});

// Kills: a dependency direction that violates docs/architecture.md (including a cycle).
test("package dependencies match the layer table", async () => {
  const { layers } = await eslintScope();
  for (const dir of packageDirs()) {
    const manifest = await readJson(`packages/${dir}/package.json`);
    for (const [name, version] of internalDeps(manifest)) {
      expect({ dir, name, version }).toEqual({ dir, name, version: "workspace:*" });
    }
    expect({ dir, internal: internalNames(manifest) }).toEqual({
      dir,
      internal: [...(layers[dir] ?? [])].sort(),
    });
  }
});

// Kills: the layer check reading only dependencies, so a devDependency, peerDependency or optionalDependency escapes it.
test("internal dependencies are read from every dependency field", async () => {
  const { layers } = await eslintScope();
  for (const field of DEP_FIELDS) {
    const contract = { name: "@cell/contract", [field]: { "@cell/backends": "workspace:*" } };
    expect({ field, internal: internalNames(contract) }).toEqual({ field, internal: ["backends"] });
    expect(internalNames(contract)).not.toEqual([...(layers["contract"] ?? [])]);
  }
});

// The entry points a package has besides its main one.
const SUBPATHS: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  backends: { "./helper-entry": "./src/linux/helper-entry.ts" },
  contract: { "./untrusted": "./src/untrusted/index.ts" },
};

// Kills: a package manifest that exports built output, drops ESM, or becomes publishable by accident.
test("every package manifest follows the workspace convention", async () => {
  for (const dir of packageDirs()) {
    const manifest = await readJson(`packages/${dir}/package.json`);
    expect(manifest["name"]).toBe(`@cell/${dir}`);
    expect(manifest["private"]).toBe(true);
    expect(manifest["type"]).toBe("module");
    expect(manifest["main"]).toBe("./src/index.ts");
    expect(manifest["exports"]).toEqual({ ".": "./src/index.ts", ...SUBPATHS[dir] });
  }
});

// Kills: a caret or tilde range slipping into any manifest (every version is an exact pin).
test("every external dependency is pinned exactly", async () => {
  const manifests = ["package.json", ...packageDirs().map((dir) => `packages/${dir}/package.json`)];
  for (const path of manifests) {
    const manifest = await readJson(path);
    for (const field of DEP_FIELDS) {
      for (const [name, version] of Object.entries(deps(manifest, field))) {
        if (version === "workspace:*") {
          continue;
        }
        expect({ path, name, version, ranged: RANGE.test(version) }).toEqual({
          path,
          name,
          version,
          ranged: false,
        });
      }
    }
  }
});

// Kills: a package that escapes the strict base config, the test preload, or has no tests.
test("every package extends the strict base, preloads the test setup and has tests", async () => {
  for (const dir of packageDirs()) {
    const tsconfig = await readJson(`packages/${dir}/tsconfig.json`);
    expect(tsconfig["extends"]).toBe("../../tsconfig.base.json");
    expect(tsconfig["compilerOptions"]).toBeUndefined();
    const bunfig = await Bun.file(join(ROOT, `packages/${dir}/bunfig.toml`)).text();
    expect(bunfig).toContain('preload = ["../../test/setup.ts"]');
    expect((await repoFiles(`packages/${dir}/test/*.test.ts`)).length).toBeGreaterThan(0);
    expect(await Bun.file(join(ROOT, `packages/${dir}/src/index.ts`)).exists()).toBe(true);
  }
});

// Kills: a strictness flag removed or relaxed in tsconfig.base.json.
test("the base tsconfig keeps every strict flag", async () => {
  const base = await readJson("tsconfig.base.json");
  expect(base["compilerOptions"]).toMatchObject({
    allowUnreachableCode: false,
    allowUnusedLabels: false,
    erasableSyntaxOnly: true,
    exactOptionalPropertyTypes: true,
    noFallthroughCasesInSwitch: true,
    noImplicitOverride: true,
    noImplicitReturns: true,
    noPropertyAccessFromIndexSignature: true,
    noUncheckedIndexedAccess: true,
    noUnusedLocals: true,
    noUnusedParameters: true,
    skipLibCheck: false,
    strict: true,
    useUnknownInCatchVariables: true,
    verbatimModuleSyntax: true,
  });
});
