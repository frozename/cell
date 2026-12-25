import { beforeAll, expect, test } from "bun:test";
import { ESLint } from "eslint";
import { join } from "node:path";

import { eslintScope, isRecord, ROOT } from "./repo.js";

const eslint = new ESLint({ cwd: ROOT });

async function configFor(path: string): Promise<Record<string, unknown>> {
  const config: unknown = await eslint.calculateConfigForFile(join(ROOT, path));
  if (!isRecord(config)) {
    throw new Error(`no eslint config for ${path}`);
  }
  return config;
}

function ruleText(config: Record<string, unknown>, rule: string): string {
  const rules = config["rules"];
  return isRecord(rules) ? JSON.stringify(rules[rule]) : "";
}

// The first config lookup loads every ESLint plugin; later ones take milliseconds. Load them once
// here, so no single test pays for it: 0.5 to 0.7 s idle, up to 1.3 s with eight busy processes on
// ten cores. In a separate batch, whose idle runs were also slow (up to 1.7 s), it reached 1.9 s.
beforeAll(async () => {
  await configFor("packages/contract/src/index.ts");
}, 30_000);

// Kills: inline eslint-disable comments re-allowed, which reopens per-line escapes.
test("inline eslint configuration is disabled", async () => {
  const config = await configFor("packages/contract/src/index.ts");
  expect(config["linterOptions"]).toMatchObject({ noInlineConfig: true });
});

// Kills: a package's src escaping its layer rule (an import the architecture forbids).
test("each package's src forbids every package outside its layer", async () => {
  const { layers } = await eslintScope();
  for (const [pkg, allowed] of Object.entries(layers)) {
    const text = ruleText(await configFor(`packages/${pkg}/src/index.ts`), "no-restricted-imports");
    for (const other of Object.keys(layers)) {
      const mentioned = text.includes(`"@cell/${other}"`);
      expect({ pkg, other, forbidden: mentioned }).toEqual({
        pkg,
        other,
        forbidden: other !== pkg && !allowed.includes(other),
      });
    }
  }
});

// Kills: the ts-comment ban relaxed to allow-with-description.
test("ts-ignore, ts-nocheck and ts-expect-error are banned", async () => {
  const text = ruleText(await configFor("scripts/run.ts"), "@typescript-eslint/ban-ts-comment");
  expect(text).toContain('"ts-expect-error":true');
  expect(text).toContain('"ts-ignore":true');
  expect(text).toContain('"ts-nocheck":true');
});

// Kills: the untrusted-path rule switched off in runtime code.
test("runtime code keeps the non-literal fs filename rule", async () => {
  const text = ruleText(
    await configFor("packages/executor/src/env.ts"),
    "security/detect-non-literal-fs-filename",
  );
  expect(text).toMatch(/^\[2|^\["error"|^2|^"error"/);
});
