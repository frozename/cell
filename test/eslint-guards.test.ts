// Lint fixtures: each case lints a snippet as if it lived at a real path and
// checks the guard fires (or, for a permitted place, does not). The snippets
// are never written to disk.
import { expect, test } from "bun:test";
import { ESLint } from "eslint";
import { join } from "node:path";

import { isRecord, repoFiles, ROOT } from "./repo.js";

// typescript-eslint infers a "single run" when CI=true and then parses each file
// from the TypeScript program it builds off disk, not from the text handed to
// lintText. Every fixture lints a real path, so under CI the rules would see the
// committed file instead of the snippet. Keep the inference off for this harness.
const eslint = new ESLint({
  cwd: ROOT,
  overrideConfig: {
    languageOptions: { parserOptions: { disallowAutomaticSingleRunInference: true } },
  },
});

async function flagged(path: string, code: string, rule: string): Promise<boolean> {
  const [result] = await eslint.lintText(code, { filePath: join(ROOT, path) });
  if (result === undefined || result.fatalErrorCount > 0) {
    throw new Error(`${path}: fixture did not parse`);
  }
  return result.messages.some((message) => message.ruleId === rule);
}

async function ruleText(path: string, rule: string): Promise<string> {
  const config: unknown = await eslint.calculateConfigForFile(join(ROOT, path));
  const rules = isRecord(config) ? config["rules"] : undefined;
  return isRecord(rules) ? JSON.stringify(rules[rule]) : "";
}

const IMPORTS = "no-restricted-imports";
const PROPERTIES = "no-restricted-properties";
const SYNTAX = "no-restricted-syntax";

// The first lint builds the TypeScript programs for every parser project, which
// is slow on a cold CI runner.
const LINT_TIMEOUT = 60_000;

// Kills: env or platform reachable through a named import from node:process or node:os outside the allowed places.
test(
  "named env and platform imports are rejected outside their owners",
  async () => {
    const cases: [string, string][] = [
      ["packages/sdk/src/index.ts", 'import { env } from "node:process";\nexport const a = env;\n'],
      [
        "packages/sdk/src/index.ts",
        'import { platform } from "node:process";\nexport const a = platform;\n',
      ],
      [
        "packages/sdk/src/index.ts",
        'import { platform } from "node:os";\nexport const a = platform;\n',
      ],
      [
        "packages/executor/src/backend.ts",
        'import { env } from "node:process";\nexport const a = env;\n',
      ],
      [
        "packages/backends/src/pending.ts",
        'import { env } from "node:process";\nexport const a = env;\n',
      ],
      [
        "packages/backends/src/linux/index.ts",
        'import { env } from "node:process";\nexport const a = env;\n',
      ],
    ];
    for (const [path, code] of cases) {
      expect({ path, code, flagged: await flagged(path, code, IMPORTS) }).toEqual({
        path,
        code,
        flagged: true,
      });
    }
  },
  LINT_TIMEOUT,
);

// Kills: platform code allowed anywhere in @cell/backends instead of only its OS directories and dispatch.
test(
  "platform checks are allowed only in the backend OS directories and the dispatch",
  async () => {
    const property = "export const a = process.platform;\n";
    const named = 'import { platform } from "node:os";\nexport const a = platform();\n';
    const cases: [string, boolean][] = [
      ["packages/backends/src/pending.ts", true],
      ["packages/executor/src/backend.ts", true],
      ["packages/backends/src/index.ts", false],
      ["packages/backends/src/linux/index.ts", false],
      ["packages/backends/src/darwin/index.ts", false],
    ];
    for (const [path, expected] of cases) {
      expect({ path, property: await flagged(path, property, PROPERTIES) }).toEqual({
        path,
        property: expected,
      });
      expect({ path, named: await flagged(path, named, IMPORTS) }).toEqual({
        path,
        named: expected,
      });
    }
  },
  LINT_TIMEOUT,
);

// Kills: os.platform() reached through a default import of node:os.
test(
  "os.platform is rejected outside the backend OS directories",
  async () => {
    const code = 'import os from "node:os";\nexport const a = os.platform();\n';
    expect(await flagged("packages/sdk/src/index.ts", code, PROPERTIES)).toBe(true);
  },
  LINT_TIMEOUT,
);

// Kills: a dynamic import() used to reach a module the layer rules forbid.
test(
  "dynamic import is rejected in packages, package tests and scripts",
  async () => {
    const code = 'export const a = await import("node:fs");\n';
    for (const path of [
      "packages/sdk/src/index.ts",
      "packages/sdk/test/contract-match.test.ts",
      "packages/backends/src/index.ts",
      "scripts/run.ts",
      "test/check-ci.test.ts",
    ]) {
      expect({ path, flagged: await flagged(path, code, SYNTAX) }).toEqual({ path, flagged: true });
    }
  },
  LINT_TIMEOUT,
);

// Kills: the dynamic-import exception widened beyond the one documented file (test/repo.ts).
test(
  "only test/repo.ts may use dynamic import",
  async () => {
    const exempt: string[] = [];
    for (const file of await repoFiles("*.ts")) {
      if (!(await ruleText(file, SYNTAX)).includes("ImportExpression")) {
        exempt.push(file);
      }
    }
    expect(exempt).toEqual(["test/repo.ts"]);
  },
  LINT_TIMEOUT,
);

// Kills: a synchronous subprocess reached through a default or namespace import, or a member access.
test(
  "synchronous subprocesses are rejected however they are reached",
  async () => {
    const defaultImport = 'import cp from "node:child_process";\nexport const a = cp;\n';
    expect(await flagged("scripts/run.ts", defaultImport, IMPORTS)).toBe(true);
    for (const code of [
      'import * as cp from "node:child_process";\nexport const a = cp.execSync;\n',
      'import * as cp from "node:child_process";\nexport const a = cp.execFileSync;\n',
      'import * as cp from "node:child_process";\nexport const a = cp["spawnSync"];\n',
      "export const a = Bun.spawnSync;\n",
    ]) {
      for (const path of ["scripts/run.ts", "packages/executor/src/backend.ts", "test/repo.ts"]) {
        expect({ path, code, flagged: await flagged(path, code, SYNTAX) }).toEqual({
          path,
          code,
          flagged: true,
        });
      }
    }
  },
  LINT_TIMEOUT,
);

// Kills: a package's tests importing a package outside its layer, or host modules into contract tests.
test(
  "package tests follow their package's layer",
  async () => {
    const outside = 'import { ENV } from "@cell/executor";\nexport const a = ENV;\n';
    expect(await flagged("packages/sdk/test/contract-match.test.ts", outside, IMPORTS)).toBe(true);
    const hostInContract = 'import { tmpdir } from "node:os";\nexport const a = tmpdir;\n';
    expect(
      await flagged("packages/contract/test/contract-version.test.ts", hostInContract, IMPORTS),
    ).toBe(true);
    const runner = 'import { expect } from "bun:test";\nexport const a = expect;\n';
    expect(await flagged("packages/contract/test/contract-version.test.ts", runner, IMPORTS)).toBe(
      false,
    );
    const ownPackage = 'import { CONTRACT_VERSION } from "@cell/contract";\nexport const a = 1;\n';
    expect(await flagged("packages/sdk/test/contract-match.test.ts", ownPackage, IMPORTS)).toBe(
      false,
    );
  },
  LINT_TIMEOUT,
);

// Kills: a conditional, failing or placeholder variant of test, it or describe slipping past lint.
test(
  "conditional, failing and todo test variants are rejected",
  async () => {
    const path = "packages/sdk/test/contract-match.test.ts";
    for (const code of [
      'test.skipIf(true)("a", () => {});\n',
      'test.todoIf(true)("a", () => {});\n',
      'test.if(true)("a", () => {});\n',
      'test.failing("a", () => {});\n',
      'test.todo("a");\n',
      'it.skipIf(true)("a", () => {});\n',
      'it.todoIf(true)("a", () => {});\n',
      'it.if(true)("a", () => {});\n',
      'it.failing("a", () => {});\n',
      'it.todo("a");\n',
      'describe.skipIf(true)("a", () => {});\n',
      'describe.if(true)("a", () => {});\n',
      'describe.todo("a", () => {});\n',
      'describe.todoIf(true)("a", () => {});\n',
      'describe.failing("a", () => {});\n',
    ]) {
      const source = `import { describe, it, test } from "bun:test";\n${code}`;
      expect({ code, flagged: await flagged(path, source, PROPERTIES) }).toEqual({
        code,
        flagged: true,
      });
    }
  },
  LINT_TIMEOUT,
);

// Kills: the env-reading exemption extended to an env.ts outside the executor registry.
test(
  "only the executor registry may read the environment",
  async () => {
    expect(await ruleText("packages/executor/src/env.ts", PROPERTIES)).not.toContain('"env"');
    for (const path of [
      "packages/sdk/src/env.ts",
      "packages/contract/src/env.ts",
      "packages/conformance/src/env.ts",
      "packages/backends/src/env.ts",
      "packages/executor/src/index.ts",
    ]) {
      expect({ path, restricted: (await ruleText(path, PROPERTIES)).includes('"env"') }).toEqual({
        path,
        restricted: true,
      });
    }
  },
  LINT_TIMEOUT,
);

// Kills: the root .mjs config files dropped from lint by a global ignore.
test(
  "the root config modules are linted",
  async () => {
    for (const file of ["eslint.config.mjs", "prettier.config.mjs"]) {
      expect({ file, ignored: await eslint.isPathIgnored(join(ROOT, file)) }).toEqual({
        file,
        ignored: false,
      });
      expect({ file, linted: (await ruleText(file, "no-undef")).length > 2 }).toEqual({
        file,
        linted: true,
      });
    }
  },
  LINT_TIMEOUT,
);

async function expectFlagged(
  rule: string,
  cases: readonly (readonly [string, string, boolean])[],
): Promise<void> {
  for (const [path, code, expected] of cases) {
    expect({ path, code, flagged: await flagged(path, code, rule) }).toEqual({
      path,
      code,
      flagged: expected,
    });
  }
}

// Kills: import.meta.env, globalThis.process.env or globalThis.Bun.env read in a package outside the registry.
test(
  "environment reads through import.meta or globalThis are rejected in packages",
  async () => {
    const reads = [
      "export const a = import.meta.env;\n",
      "export const a = globalThis.process.env;\n",
      "export const a = globalThis.Bun.env;\n",
    ];
    const paths = [
      "packages/sdk/src/index.ts",
      "packages/sdk/test/contract-match.test.ts",
      "packages/contract/src/index.ts",
      "packages/executor/src/backend.ts",
      "packages/executor/test/env.test.ts",
      "packages/backends/src/linux/index.ts",
      "packages/backends/src/index.ts",
    ];
    await expectFlagged(
      SYNTAX,
      paths.flatMap((path) => reads.map((code) => [path, code, true] as const)),
    );
    await expectFlagged(SYNTAX, [
      ["packages/executor/src/env.ts", reads[1] ?? "", false],
      ["packages/sdk/src/index.ts", "export const a = import.meta.dir;\n", false],
    ]);
  },
  LINT_TIMEOUT,
);

// Kills: env or the host platform reached through an aliased default or namespace import, or os.type/release/version.
test(
  "default, namespace and host-naming imports of node:process and node:os are rejected",
  async () => {
    const sdk = "packages/sdk/src/index.ts";
    await expectFlagged(IMPORTS, [
      [sdk, 'import proc from "node:process";\nexport const a = proc.env;\n', true],
      [sdk, 'import proc from "process";\nexport const a = proc.env;\n', true],
      [sdk, 'import * as proc from "node:process";\nexport const a = proc.env;\n', true],
      [sdk, 'import host from "node:os";\nexport const a = host.platform();\n', true],
      [sdk, 'import host from "os";\nexport const a = host.platform();\n', true],
      [sdk, 'import { type } from "node:os";\nexport const a = type();\n', true],
      [sdk, 'import { release } from "node:os";\nexport const a = release();\n', true],
      [sdk, 'import { version } from "node:os";\nexport const a = version();\n', true],
      [
        "packages/backends/src/linux/index.ts",
        'import proc from "node:process";\nexport const a = proc.env;\n',
        true,
      ],
      [
        "packages/executor/src/backend.ts",
        'import { tmpdir } from "node:os";\nexport const a = tmpdir();\n',
        false,
      ],
      [
        "packages/executor/src/env.ts",
        'import { homedir } from "node:os";\nexport const a = homedir();\n',
        false,
      ],
      [
        "packages/backends/src/darwin/index.ts",
        'import host from "node:os";\nexport const a = host.release();\n',
        false,
      ],
      [
        "packages/backends/src/index.ts",
        'import { type } from "node:os";\nexport const a = type();\n',
        false,
      ],
    ]);
  },
  LINT_TIMEOUT,
);

// Kills: the platform rule dropping "default" for node:process, leaving only the env rule to stop proc.platform.
test(
  "a default import of node:process is rejected as a platform check too",
  async () => {
    const code = 'import proc from "node:process";\nexport const a = proc.platform;\n';
    const [result] = await eslint.lintText(code, {
      filePath: join(ROOT, "packages/sdk/src/index.ts"),
    });
    const texts = (result?.messages ?? [])
      .filter((message) => message.ruleId === IMPORTS)
      .map((message) => message.message);
    expect(texts.some((text) => text.includes("Platform checks live only"))).toBe(true);
    expect(texts.some((text) => text.includes("Only the registry"))).toBe(true);
  },
  LINT_TIMEOUT,
);

// Kills: import.meta.require used to load a module the layer rules forbid.
test(
  "import.meta.require is rejected everywhere",
  async () => {
    const code = 'export const a: unknown = import.meta.require("node:fs");\n';
    await expectFlagged(
      SYNTAX,
      [
        "packages/sdk/src/index.ts",
        "packages/executor/src/env.ts",
        "packages/backends/src/linux/index.ts",
        "packages/conformance/test/hello.test.ts",
        "scripts/run.ts",
        "test/repo.ts",
        "test/check-ci.test.ts",
      ].map((path) => [path, code, true] as const),
    );
    await expectFlagged(SYNTAX, [
      ["eslint.config.mjs", 'export const a = import.meta.require("node:fs");\n', true],
    ]);
  },
  LINT_TIMEOUT,
);

// Kills: test, it, describe or expect imported from bun:test under another name or through a namespace.
test(
  "bun:test runner functions keep their names",
  async () => {
    const cases: (readonly [string, string, boolean])[] = [];
    for (const path of ["packages/sdk/test/contract-match.test.ts", "test/hooks.test.ts"]) {
      for (const name of ["test", "it", "describe", "expect"]) {
        cases.push([path, `import { ${name} as alias } from "bun:test";\nalias.only;\n`, true]);
      }
      cases.push(
        [path, 'import * as bt from "bun:test";\nbt.test.only;\n', true],
        [
          path,
          'import { expect, test } from "bun:test";\nexport const a = [expect, test];\n',
          false,
        ],
        [path, 'import { test as test } from "bun:test";\ntest("a", () => {});\n', false],
      );
    }
    await expectFlagged(SYNTAX, cases);
  },
  LINT_TIMEOUT,
);

// Kills: env reached through Bun's own module by a named, default or namespace import.
test(
  "env imported from bun is rejected outside the registry",
  async () => {
    const reads = [
      'import { env } from "bun";\nexport const a = env;\n',
      'import runtime from "bun";\nexport const a: unknown = runtime;\n',
      'import * as runtime from "bun";\nexport const a = runtime.env;\n',
    ];
    const paths = [
      "packages/sdk/src/index.ts",
      "packages/sdk/test/contract-match.test.ts",
      "packages/executor/src/backend.ts",
      "packages/backends/src/linux/index.ts",
    ];
    await expectFlagged(
      IMPORTS,
      paths.flatMap((path) => reads.map((code) => [path, code, true] as const)),
    );
    await expectFlagged(IMPORTS, [
      [
        "packages/executor/src/backend.ts",
        'import { file } from "bun";\nexport const a = file;\n',
        false,
      ],
    ]);
  },
  LINT_TIMEOUT,
);

const GLOBALS = "no-restricted-globals";

// Kills: the process global reachable in a package outside the registry and the platform files,
// through Reflect, a local copy, a property descriptor, destructuring off globalThis or getBuiltinModule.
test(
  "the process global is rejected in packages outside the registry and platform files",
  async () => {
    const reads: (readonly [string, string])[] = [
      [GLOBALS, 'export const a: unknown = Reflect.get(process, "env");\n'],
      [GLOBALS, "const proc = process;\nexport const a = proc.env;\n"],
      [GLOBALS, 'export const a = Object.getOwnPropertyDescriptor(process, "env");\n'],
      [GLOBALS, 'export const a = process.getBuiltinModule("node:os");\n'],
      [SYNTAX, "const { process: proc } = globalThis;\nexport const a = proc;\n"],
      [SYNTAX, "const { Bun: runtime } = globalThis;\nexport const a = runtime;\n"],
      [SYNTAX, "export const a = globalThis.process;\n"],
      [SYNTAX, 'export const a = globalThis["process"];\n'],
    ];
    const paths = [
      "packages/contract/src/index.ts",
      "packages/sdk/src/index.ts",
      "packages/sdk/test/contract-match.test.ts",
      "packages/conformance/src/index.ts",
      "packages/executor/src/backend.ts",
      "packages/executor/test/env.test.ts",
      "packages/backends/src/pending.ts",
      "packages/backends/test/platform.test.ts",
    ];
    for (const [rule, code] of reads) {
      await expectFlagged(
        rule,
        paths.map((path) => [path, code, true] as const),
      );
    }
    await expectFlagged(GLOBALS, [
      ["packages/executor/src/env.ts", "export const a = process.env;\n", false],
      ["packages/backends/src/index.ts", "export const a = process.platform;\n", false],
      ["packages/backends/src/darwin/index.ts", "export const a = process.platform;\n", false],
      ["scripts/run.ts", "export const a = process.cwd();\n", false],
    ]);
  },
  LINT_TIMEOUT,
);

const EVERYWHERE = [
  "eslint.config.mjs",
  "scripts/run.ts",
  "test/repo.ts",
  "test/check-ci.test.ts",
  "packages/sdk/src/index.ts",
  "packages/executor/src/env.ts",
  "packages/backends/src/index.ts",
  "packages/conformance/test/hello.test.ts",
];

// Kills: a synchronous require() obtained through createRequire, getBuiltinModule or the require global.
test(
  "createRequire, getBuiltinModule and require are rejected everywhere",
  async () => {
    const imports = [
      'import { createRequire } from "node:module";\nexport const a = createRequire;\n',
      'import { createRequire } from "module";\nexport const a = createRequire;\n',
      'import mod from "node:module";\nexport const a = mod;\n',
      'import * as mod from "node:module";\nexport const a = mod;\n',
    ];
    await expectFlagged(
      IMPORTS,
      EVERYWHERE.flatMap((path) => imports.map((code) => [path, code, true] as const)),
    );
    const builtin = 'export const a = process.getBuiltinModule("node:module");\n';
    await expectFlagged(
      SYNTAX,
      EVERYWHERE.map((path) => [path, builtin, true] as const),
    );
    const bare = 'export const a = require("node:fs");\n';
    await expectFlagged(
      GLOBALS,
      EVERYWHERE.map((path) => [path, bare, true] as const),
    );
  },
  LINT_TIMEOUT,
);

// Kills: a runner function copied to a local, assigned, or re-exported, so its variants escape the property bans.
test(
  "bun:test runner functions are not aliased or re-exported",
  async () => {
    const cases: (readonly [string, string, boolean])[] = [];
    for (const path of ["packages/sdk/test/contract-match.test.ts", "test/hooks.test.ts"]) {
      cases.push(
        [
          path,
          'import { test } from "bun:test";\nconst check = test;\ncheck.skip("a", () => {});\n',
          true,
        ],
        [path, 'import { test } from "bun:test";\nconst t = test;\nt.only("a", () => {});\n', true],
        [path, 'import { it } from "bun:test";\nconst t = it;\nt.only("a", () => {});\n', true],
        [
          path,
          'import { describe } from "bun:test";\nlet d: unknown;\nd = describe;\nd.skip("a", () => {});\n',
          true,
        ],
        [
          path,
          'import { expect } from "bun:test";\nconst e = expect;\nexport const a = e;\n',
          true,
        ],
        [path, 'export { test as check } from "bun:test";\n', true],
        [path, 'export { expect } from "bun:test";\n', true],
        [path, 'export * from "bun:test";\n', true],
        [path, 'export { mock } from "bun:test";\n', true],
        [path, 'import { test } from "bun:test";\nexport { test };\n', true],
        [path, "const tested = 1;\nexport { tested };\n", false],
      );
    }
    await expectFlagged(SYNTAX, cases);
  },
  LINT_TIMEOUT,
);

// Kills: eval allowed anywhere, or the contract reaching the runtime through the process or Bun global.
test(
  "eval is rejected everywhere and the contract touches no runtime global",
  async () => {
    const code = 'export const a = eval("1");\n';
    await expectFlagged(
      "no-eval",
      EVERYWHERE.map((path) => [path, code, true] as const),
    );
    const contract = "packages/contract/src/index.ts";
    await expectFlagged(GLOBALS, [
      [contract, "export const a = Bun.version;\n", true],
      [contract, "export const a = process.version;\n", true],
      ["packages/sdk/src/index.ts", "export const a = Bun.version;\n", false],
    ]);
  },
  LINT_TIMEOUT,
);
