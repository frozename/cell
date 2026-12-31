import js from "@eslint/js";
import prettierConfig from "eslint-config-prettier";
import { createTypeScriptImportResolver } from "eslint-import-resolver-typescript";
import importX from "eslint-plugin-import-x";
import perfectionist from "eslint-plugin-perfectionist";
import regexp from "eslint-plugin-regexp";
import security from "eslint-plugin-security";
import sonarjs from "eslint-plugin-sonarjs";
import unicorn from "eslint-plugin-unicorn";
import unusedImports from "eslint-plugin-unused-imports";
import globals from "globals";
import tseslint from "typescript-eslint";

// Keep these CONGRUENT with the type-aware parser projects' `include` globs:
// eslint must lint exactly the files those projects cover.
// test/eslint-parser-coverage.test.ts enforces it.
export const SOURCE_GLOBS = [
  "examples/**/*.ts",
  "packages/*/src/**/*.ts",
  "packages/*/test/**/*.ts",
  "scripts/**/*.ts",
  "test/**/*.ts",
];

export const PARSER_PROJECTS = ["./tsconfig.json", "./packages/*/tsconfig.json"];

// The allowed dependency directions between packages. docs/architecture.md is
// the prose version; test/workspace-layout.test.ts checks package.json agrees.
export const LAYERS = {
  contract: [],
  sdk: ["contract"],
  conformance: ["contract", "sdk"],
  executor: ["contract"],
  backends: ["contract", "executor"],
  node: ["contract", "executor", "backends"],
};

const DEEP_RELATIVE = {
  group: ["../../*"],
  message: "Import another package through @cell/<name>, never by a relative path.",
};

const SYNC_EXEC_NAMES = ["execSync", "execFileSync", "spawnSync"];
const SYNC_EXEC_MESSAGE = "Synchronous subprocesses block the executor. Use Bun.spawn.";

// "default" too: a default import reaches every synchronous export at once.
const SYNC_EXEC_PATHS = ["node:child_process", "child_process"].map((name) => ({
  name,
  importNames: ["default", ...SYNC_EXEC_NAMES],
  message: SYNC_EXEC_MESSAGE,
}));

// createRequire hands back a synchronous require(), which loads any module and
// so bypasses every import rule. Banned repo-wide, like import.meta.require.
const REQUIRE_MESSAGE = "No require(): it bypasses the layer rules. Use a static import.";
const MODULE_PATHS = ["node:module", "module"].map((name) => ({
  name,
  importNames: ["default", "createRequire"],
  message: REQUIRE_MESSAGE,
}));

const BASE_PATHS = [...SYNC_EXEC_PATHS, ...MODULE_PATHS];

const ENV_MESSAGE =
  "Only the registry, packages/executor/src/env.ts, reads the environment. Use readEnv from @cell/executor.";
const PLATFORM_MESSAGE =
  "Platform checks live only in packages/backends/src/{linux,darwin}/ and the dispatch in packages/backends/src/index.ts.";

// "default" too: `import proc from "node:process"` reaches proc.env, which no
// property rule sees because the local name is not `process`. Bun's own module
// exports env as well. A namespace import is rejected with any importNames.
const ENV_IMPORTS = ["node:process", "process", "bun"].map((name) => ({
  name,
  importNames: ["default", "env"],
  message: ENV_MESSAGE,
}));

// The same for the platform: an aliased default import reaches .platform, and
// node:os names the host through type(), release() and version() as well.
// Other named imports (tmpdir, homedir) stay allowed.
const PLATFORM_IMPORTS = [
  ...["node:process", "process"].map((name) => ({
    name,
    importNames: ["default", "platform"],
    message: PLATFORM_MESSAGE,
  })),
  ...["node:os", "os"].map((name) => ({
    name,
    importNames: ["default", "platform", "type", "release", "version"],
    message: PLATFORM_MESSAGE,
  })),
];

// The only files that may name the host platform (docs/architecture.md).
const PLATFORM_FILES = [
  "packages/backends/src/index.ts",
  "packages/backends/src/linux/**/*.ts",
  "packages/backends/src/darwin/**/*.ts",
];

// The only file that may read the environment: the CELL_* registry. Clients
// (sdk, conformance) and the contract take configuration as arguments.
const ENV_REGISTRY = "packages/executor/src/env.ts";

function layerRule(pkg, allowed, { env = false, platform = false, tests = false } = {}) {
  const forbidden = Object.keys(LAYERS)
    .filter((other) => other !== pkg && !allowed.includes(other))
    .map((other) => `@cell/${other}`);
  const patterns = [DEEP_RELATIVE];
  if (forbidden.length > 0) {
    patterns.push({
      group: forbidden,
      message: `@cell/${pkg} may depend only on: ${allowed.length > 0 ? allowed.join(", ") : "nothing"} (docs/architecture.md).`,
    });
  }
  if (pkg === "contract") {
    patterns.push({
      group: ["node:*", "bun", "bun:*", ...(tests ? ["!bun:test"] : [])],
      message: "@cell/contract is pure: no runtime or host imports (its tests may use bun:test).",
    });
  }
  const paths = [...BASE_PATHS, ...(env ? [] : ENV_IMPORTS), ...(platform ? [] : PLATFORM_IMPORTS)];
  return ["error", { paths, patterns }];
}

// One list for every runner function: a variant Bun adds to one of them tends
// to reach the others, and a per-function list drifts.
const RUNNER_FUNCTIONS = ["test", "it", "describe", "expect"];
const TEST_VARIANTS = ["only", "skip", "skipIf", "todo", "todoIf", "if", "failing"];

const RESTRICTED_PROPERTIES = [
  { object: "Bun", property: "spawnSync", message: "Use Bun.spawn." },
  ...["test", "it", "describe"].flatMap((object) =>
    TEST_VARIANTS.map((property) => ({
      object,
      property,
      message:
        "Every test runs, unconditionally, and passes: no focused, skipped, conditional, todo or failing variants.",
    })),
  ),
];

const ENV_ACCESS = [
  { object: "process", property: "env", message: ENV_MESSAGE },
  { object: "Bun", property: "env", message: ENV_MESSAGE },
];

const PLATFORM_ACCESS = [
  { object: "process", property: "platform", message: PLATFORM_MESSAGE },
  { object: "os", property: "platform", message: PLATFORM_MESSAGE },
];

function layerProperties({ env = false, platform = false } = {}) {
  return [
    "error",
    ...RESTRICTED_PROPERTIES,
    ...(env ? [] : ENV_ACCESS),
    ...(platform ? [] : PLATFORM_ACCESS),
  ];
}

const NO_DYNAMIC_IMPORT = {
  selector: "ImportExpression",
  message: "No dynamic import(): it bypasses the layer rules.",
};

// Mirrors penumbra's text scan: any member access named like a synchronous
// subprocess, whatever object it hangs off and however it was imported.
const NO_SYNC_EXEC = [
  {
    selector: "MemberExpression[property.name=/^(execSync|execFileSync|spawnSync)$/]",
    message: SYNC_EXEC_MESSAGE,
  },
  {
    selector: "MemberExpression[property.value=/^(execSync|execFileSync|spawnSync)$/]",
    message: SYNC_EXEC_MESSAGE,
  },
];

// import.meta.require is a synchronous require(): like import(), it bypasses
// the layer rules. Banned repo-wide.
const NO_META_REQUIRE = {
  selector: 'MemberExpression[object.type="MetaProperty"][property.name="require"]',
  message: "No import.meta.require: it bypasses the layer rules.",
};

// process.getBuiltinModule("node:module") reaches createRequire, and
// getBuiltinModule("node:os") the host, without an import any rule can see.
const NO_GET_BUILTIN = {
  selector: 'MemberExpression[property.name="getBuiltinModule"]',
  message: "No getBuiltinModule: it bypasses the layer rules. Use a static import.",
};

// The runner's functions keep their names: the test-variant property bans and
// the Kills check match test, it, describe and expect by name, so an alias, a
// namespace import, a local copy or a re-export would slip past both.
const RUNNER_NAMES = `/^(${RUNNER_FUNCTIONS.join("|")})$/`;
const ALIAS_MESSAGE =
  "Use test, it, describe and expect from bun:test directly, under their own names.";
const NO_BUN_TEST_ALIAS = [
  ...RUNNER_FUNCTIONS.map((name) => ({
    selector: `ImportDeclaration[source.value="bun:test"] > ImportSpecifier[imported.name="${name}"][local.name!="${name}"]`,
    message: `Import ${name} from bun:test under its own name.`,
  })),
  {
    selector: 'ImportDeclaration[source.value="bun:test"] > ImportNamespaceSpecifier',
    message: "Import bun:test by name, not as a namespace.",
  },
  ...[
    `VariableDeclarator[init.type="Identifier"][init.name=${RUNNER_NAMES}]`,
    `AssignmentExpression[right.type="Identifier"][right.name=${RUNNER_NAMES}]`,
    'ExportNamedDeclaration[source.value="bun:test"]',
    'ExportAllDeclaration[source.value="bun:test"]',
    `ExportSpecifier[local.name=${RUNNER_NAMES}]`,
  ].map((selector) => ({ selector, message: ALIAS_MESSAGE })),
];

const BASE_SYNTAX = [NO_META_REQUIRE, NO_GET_BUILTIN, ...NO_BUN_TEST_ALIAS, ...NO_SYNC_EXEC];

const RESTRICTED_SYNTAX = ["error", NO_DYNAMIC_IMPORT, ...BASE_SYNTAX];

// Environment reads the property rules miss: import.meta.env, and process.env
// or Bun.env reached through another object (globalThis.process.env), or the
// process object taken off globalThis (which the restricted global misses).
const ENV_SYNTAX = [
  'MemberExpression[object.type="MetaProperty"][property.name="env"]',
  'MemberExpression[property.name="env"][object.property.name=/^(process|Bun)$/]',
  'MemberExpression[object.name="globalThis"][property.name="process"]',
  'MemberExpression[object.name="globalThis"][property.value="process"]',
  'VariableDeclarator[init.name="globalThis"] > ObjectPattern > Property[key.name=/^(process|Bun)$/]',
].map((selector) => ({ selector, message: ENV_MESSAGE }));

// Any reference to the process global outside the registry and the platform
// files: Reflect.get(process, "env"), a local copy (const proc = process) and a
// property descriptor all read the environment past the property rules. require
// is banned repo-wide: it loads any module past the import rules.
const NO_REQUIRE_GLOBAL = { name: "require", message: REQUIRE_MESSAGE };
const BASE_GLOBALS = ["error", NO_REQUIRE_GLOBAL];
const PACKAGE_GLOBALS = [...BASE_GLOBALS, { name: "process", message: ENV_MESSAGE }];
// The contract is pure: no runtime object at all.
const CONTRACT_GLOBALS = [
  ...PACKAGE_GLOBALS,
  { name: "Bun", message: "@cell/contract is pure: no runtime or host access." },
];

function layerSyntax({ env = false } = {}) {
  return [...RESTRICTED_SYNTAX, ...(env ? [] : ENV_SYNTAX)];
}

function layerBlocks(pkg, allowed) {
  return [
    {
      files: [`packages/${pkg}/src/**/*.ts`],
      rules: {
        "no-restricted-globals": pkg === "contract" ? CONTRACT_GLOBALS : PACKAGE_GLOBALS,
        "no-restricted-imports": layerRule(pkg, allowed),
        "no-restricted-properties": layerProperties(),
        "no-restricted-syntax": layerSyntax(),
      },
    },
    {
      // A package's tests are inside its layer: they may import their own
      // package, their own helpers and bun:test, and nothing the src may not.
      files: [`packages/${pkg}/test/**/*.ts`],
      rules: {
        "no-restricted-globals": PACKAGE_GLOBALS,
        "no-restricted-imports": layerRule(pkg, allowed, { tests: true }),
        "no-restricted-properties": layerProperties(),
        "no-restricted-syntax": layerSyntax(),
      },
    },
  ];
}

export default tseslint.config(
  {
    // Global ignores MUST be the sole key in this object; with any other key
    // eslint treats them as config-scoped and they exclude nothing globally.
    ignores: ["**/node_modules/**", "**/dist/**", "**/*.d.ts", "bun.lock"],
  },
  {
    linterOptions: {
      // No inline eslint comments at all: a rule is changed here, in review, or not at all.
      noInlineConfig: true,
      reportUnusedDisableDirectives: "error",
    },
  },
  {
    // The root config modules (this file, prettier.config.mjs): plain ESM, no
    // type information, so the untyped recommended set plus the repo-wide bans.
    files: ["*.mjs"],
    ...js.configs.recommended,
    languageOptions: { globals: globals.node },
    rules: {
      ...js.configs.recommended.rules,
      "no-eval": "error",
      "no-restricted-globals": BASE_GLOBALS,
      "no-restricted-imports": ["error", { paths: BASE_PATHS, patterns: [DEEP_RELATIVE] }],
      "no-restricted-properties": ["error", ...RESTRICTED_PROPERTIES],
      "no-restricted-syntax": RESTRICTED_SYNTAX,
      curly: ["error", "all"],
      eqeqeq: ["error", "always"],
      "no-var": "error",
      "prefer-const": "error",
    },
  },
  { ...js.configs.recommended, files: SOURCE_GLOBS },
  ...tseslint.configs.strictTypeChecked.map((config) => ({ ...config, files: SOURCE_GLOBS })),
  ...tseslint.configs.stylisticTypeChecked.map((config) => ({ ...config, files: SOURCE_GLOBS })),
  {
    files: SOURCE_GLOBS,
    languageOptions: {
      parserOptions: {
        projectService: false,
        project: PARSER_PROJECTS,
        tsconfigRootDir: import.meta.dirname,
      },
      globals: { ...globals.node, Bun: "readonly" },
    },
    plugins: {
      unicorn,
      "import-x": importX,
      "unused-imports": unusedImports,
      sonarjs,
      perfectionist,
      regexp,
      security,
    },
    settings: {
      "import-x/resolver-next": [
        createTypeScriptImportResolver({
          project: PARSER_PROJECTS,
          alwaysTryTypes: true,
          noWarnOnMultipleProjects: true,
        }),
      ],
    },
    rules: {
      "@typescript-eslint/ban-ts-comment": [
        "error",
        {
          "ts-check": false,
          "ts-expect-error": true,
          "ts-ignore": true,
          "ts-nocheck": true,
        },
      ],
      "@typescript-eslint/no-floating-promises": "error",
      "@typescript-eslint/no-misused-promises": "error",
      "@typescript-eslint/await-thenable": "error",
      "@typescript-eslint/return-await": ["error", "always"],
      "@typescript-eslint/require-await": "error",
      "@typescript-eslint/switch-exhaustiveness-check": [
        "error",
        { considerDefaultExhaustiveForUnions: false, requireDefaultForNonUnion: true },
      ],
      "@typescript-eslint/no-unsafe-assignment": "error",
      "@typescript-eslint/no-unsafe-member-access": "error",
      "@typescript-eslint/no-unsafe-call": "error",
      "@typescript-eslint/no-unsafe-return": "error",
      "@typescript-eslint/no-unsafe-argument": "error",
      "@typescript-eslint/only-throw-error": "error",
      "@typescript-eslint/no-explicit-any": "error",
      "@typescript-eslint/no-non-null-assertion": "error",
      "@typescript-eslint/explicit-function-return-type": [
        "error",
        { allowExpressions: false, allowTypedFunctionExpressions: true },
      ],
      "@typescript-eslint/explicit-module-boundary-types": "error",
      "@typescript-eslint/consistent-type-imports": [
        "error",
        { prefer: "type-imports", fixStyle: "inline-type-imports" },
      ],
      "@typescript-eslint/consistent-type-exports": [
        "error",
        { fixMixedExportsWithInlineTypeSpecifier: true },
      ],
      "@typescript-eslint/no-import-type-side-effects": "error",
      "@typescript-eslint/strict-boolean-expressions": "error",
      "@typescript-eslint/prefer-readonly": "error",
      "@typescript-eslint/no-unused-vars": "off",
      "no-console": ["error", { allow: ["warn", "error"] }],
      "no-debugger": "error",
      "no-alert": "error",
      "no-param-reassign": "error",
      eqeqeq: ["error", "always"],
      curly: ["error", "all"],
      "prefer-const": "error",
      "no-var": "error",
      "no-warning-comments": [
        "error",
        { terms: ["todo", "fixme", "hack", "xxx"], location: "anywhere" },
      ],
      "no-eval": "error",
      "no-restricted-globals": BASE_GLOBALS,
      "no-restricted-imports": ["error", { paths: BASE_PATHS, patterns: [DEEP_RELATIVE] }],
      "no-restricted-properties": ["error", ...RESTRICTED_PROPERTIES],
      "no-restricted-syntax": RESTRICTED_SYNTAX,
      "unused-imports/no-unused-imports": "error",
      "unused-imports/no-unused-vars": [
        "error",
        { argsIgnorePattern: "^_", varsIgnorePattern: "^_", caughtErrorsIgnorePattern: "^_" },
      ],
      "import-x/no-cycle": "error",
      "import-x/no-duplicates": "error",
      "import-x/first": "error",
      "import-x/no-default-export": "error",
      "import-x/no-mutable-exports": "error",
      "import-x/no-relative-packages": "error",
      "import-x/no-self-import": "error",
      "import-x/no-useless-path-segments": "error",
      "regexp/no-super-linear-backtracking": "error",
      "regexp/no-unused-capturing-group": "error",
      "regexp/no-useless-flag": "error",
      "security/detect-eval-with-expression": "error",
      "security/detect-new-buffer": "error",
      "security/detect-non-literal-fs-filename": "error",
      "security/detect-non-literal-regexp": "error",
      "security/detect-unsafe-regex": "error",
      "security/detect-buffer-noassert": "error",
      "security/detect-pseudoRandomBytes": "error",
      "perfectionist/sort-imports": [
        "error",
        {
          type: "natural",
          order: "asc",
          newlinesBetween: 1,
          groups: [
            "type-import",
            ["value-builtin", "value-external"],
            ["type-internal", "value-internal"],
            ["type-parent", "type-sibling", "type-index"],
            ["value-parent", "value-sibling", "value-index"],
            "ts-equals-import",
            "unknown",
          ],
        },
      ],
      "perfectionist/sort-named-imports": ["error", { type: "natural", order: "asc" }],
      "perfectionist/sort-named-exports": ["error", { type: "natural", order: "asc" }],
      "perfectionist/sort-exports": ["error", { type: "natural", order: "asc" }],
      "max-lines": ["error", { max: 700, skipBlankLines: true, skipComments: true }],
      "max-lines-per-function": ["error", { max: 120, skipBlankLines: true, skipComments: true }],
      "sonarjs/cognitive-complexity": ["error", 12],
      "unicorn/no-for-loop": "error",
      // eslint-plugin-unicorn 81 renamed no-array-for-each to no-for-each.
      "unicorn/no-for-each": "error",
      "unicorn/prefer-node-protocol": "error",
      "unicorn/prefer-string-replace-all": "error",
      "unicorn/prefer-set-has": "error",
      "unicorn/throw-new-error": "error",
      "@typescript-eslint/prefer-readonly-parameter-types": "off",
      "@typescript-eslint/consistent-type-definitions": "off",
      "@typescript-eslint/member-ordering": "off",
      "perfectionist/sort-object-types": "off",
      "import-x/order": "off",
      complexity: "off",
      "sonarjs/no-duplicate-string": "off",
      "security/detect-object-injection": "off",
      // eslint-plugin-unicorn 81 deprecated prevent-abbreviations in favour of name-replacements.
      "unicorn/name-replacements": "off",
      "unicorn/no-null": "off",
    },
  },
  ...Object.entries(LAYERS).flatMap(([pkg, allowed]) => layerBlocks(pkg, allowed)),
  {
    files: PLATFORM_FILES,
    rules: {
      "no-restricted-globals": BASE_GLOBALS,
      "no-restricted-imports": layerRule("backends", LAYERS.backends, { platform: true }),
      "no-restricted-properties": layerProperties({ platform: true }),
    },
  },
  {
    files: [ENV_REGISTRY],
    rules: {
      "no-restricted-globals": BASE_GLOBALS,
      "no-restricted-properties": layerProperties({ env: true }),
      "no-restricted-syntax": layerSyntax({ env: true }),
    },
  },
  {
    // The real-Podman preflight is a host probe: the platform, the ambient
    // environment (the CELL_REAL_PODMAN opt-out and CI) and the process umask
    // are its declared inputs, so the env and platform import bans lift for
    // this one file. Every other guard, including the conditional test
    // variants, still applies.
    files: ["packages/backends/test/linux-real/preflight.ts"],
    rules: {
      "no-restricted-imports": layerRule("backends", LAYERS.backends, {
        env: true,
        platform: true,
      }),
    },
  },
  {
    // The root Linux-real e2e shares the backends' preflight module, which has
    // no @cell specifier: only this file may reach a package's test file by
    // relative path.
    files: ["test/linux-real/node-e2e.test.ts"],
    rules: {
      "no-restricted-imports": ["error", { paths: BASE_PATHS }],
      "import-x/no-relative-packages": "off",
    },
  },
  {
    // The single dynamic-import exception: the meta-tests load this config
    // module to read LAYERS and the scope globs, and a static import of an
    // untyped .mjs file does not type-check. It loads a fixed repository path.
    files: ["test/repo.ts"],
    rules: {
      "no-restricted-syntax": ["error", ...BASE_SYNTAX],
    },
  },
  {
    // Repository tooling and tests touch only repo and temp paths. The runtime
    // (packages/*/src) keeps the rule: it receives untrusted paths.
    files: ["scripts/**/*.ts", "test/**/*.ts", "packages/*/test/**/*.ts"],
    rules: {
      "security/detect-non-literal-fs-filename": "off",
    },
  },
  {
    files: ["**/*.test.ts"],
    rules: {
      "max-lines-per-function": "off",
    },
  },
  prettierConfig,
);
