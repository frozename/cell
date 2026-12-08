import { expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

import { isRecord, repoFiles, ROOT } from "./repo.js";

const SETUP = join(ROOT, "test/setup.ts");

async function preloads(bunfig: string): Promise<string[]> {
  const parsed: unknown = Bun.TOML.parse(await Bun.file(join(ROOT, bunfig)).text());
  const section = isRecord(parsed) ? parsed["test"] : undefined;
  const entries = isRecord(section) ? section["preload"] : undefined;
  if (!Array.isArray(entries)) {
    return [];
  }
  return entries.map((entry) => resolve(ROOT, dirname(bunfig), String(entry)));
}

// Kills: the root or a package bunfig dropping the shared preload (no CELL_ROOT isolation, no assertion check).
test("every bunfig preloads test/setup.ts", async () => {
  const bunfigs = await repoFiles("bunfig.toml", "packages/*/bunfig.toml");
  const packages = await repoFiles("packages/*/package.json");
  expect(bunfigs.length).toBe(packages.length + 1);
  for (const bunfig of bunfigs) {
    expect({ bunfig, preload: await preloads(bunfig) }).toEqual({ bunfig, preload: [SETUP] });
  }
});

async function runWithPreload(dir: string, file: string): Promise<number> {
  const proc = Bun.spawn([process.execPath, "test", `./${file}`, "--preload", SETUP], {
    cwd: dir,
    stdout: "ignore",
    stderr: "ignore",
    stdin: "ignore",
  });
  return await proc.exited;
}

// Kills: the preload no longer failing a test that makes no assertion.
test("the preload fails a test that asserts nothing", async () => {
  const dir = await mkdtemp(join(tmpdir(), "cell-preload-"));
  try {
    const header = 'import { expect, test } from "bun:test";\n';
    await writeFile(join(dir, "empty.test.ts"), `${header}test("empty", () => {});\n`);
    await writeFile(
      join(dir, "asserts.test.ts"),
      `${header}test("asserts", () => { expect(1).toBe(1); });\n`,
    );
    expect(await runWithPreload(dir, "asserts.test.ts")).toBe(0);
    expect(await runWithPreload(dir, "empty.test.ts")).not.toBe(0);
  } finally {
    await rm(dir, { force: true, recursive: true });
  }
});

// Kills: the preload dropping the Bun version check, so tests run under an unpinned Bun.
test("the preload checks the pinned Bun version", async () => {
  expect(await Bun.file(SETUP).text()).toContain("await assertPinnedBun(");
});
