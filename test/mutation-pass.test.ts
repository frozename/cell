import { expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { Mutant, MutantSet } from "../scripts/mutants/types.js";

import { MUTANT_SETS } from "../scripts/mutants/index.js";
import {
  applyMutant,
  baselineFailures,
  checkMutant,
  failedTests,
  parses,
  type PassOptions,
  runMutant,
  selectSets,
  StaleMutant,
  summarize,
} from "../scripts/mutation-pass.js";

const SOURCE = "// the answer\nexport const answer = 42;\n";
const TEST = [
  'import { expect, test } from "bun:test";',
  'import { answer } from "./src/value.ts";',
  'test("answer", () => {',
  "  expect(answer).toBe(42);",
  "});",
  "",
].join("\n");

function base(overrides: Partial<Mutant>): Mutant {
  return {
    id: "x-01",
    file: "src/value.ts",
    find: "= 42;",
    replace: "= 41;",
    change: "change the answer",
    tests: ["value.test.ts"],
    ...overrides,
  };
}

async function inFixture(check: (options: PassOptions) => Promise<void>): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "cell-mutation-pass-"));
  try {
    await mkdir(join(root, "src"));
    await writeFile(join(root, "src/value.ts"), SOURCE);
    await writeFile(join(root, "value.test.ts"), TEST);
    await mkdir(join(root, "scratch"));
    await check({
      root,
      scratch: join(root, "scratch"),
      linux: false,
      timeoutMs: 30_000,
      verbose: false,
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

// Kills: replacing every occurrence, the wrong one, or treating `$&` in the replacement as a pattern.
test("a mutant replaces its single match literally and refuses zero or several", () => {
  expect(applyMutant("a = 1; b = 2;", { find: "b = 2", replace: "b = $&" })).toBe("a = 1; b = $&;");
  expect(() => applyMutant("a = 1;", { find: "b", replace: "c" })).toThrow(StaleMutant);
  expect(() => applyMutant("b b", { find: "b", replace: "c" })).toThrow(StaleMutant);
  expect(() => applyMutant("bbb", { find: "bb", replace: "c" })).toThrow(StaleMutant);
  expect(() => applyMutant("abc", { find: "", replace: "c" })).toThrow(StaleMutant);
});

// Kills: recording a passing test or a timing suffix as kill evidence.
test("kill evidence is the names of the failed tests", () => {
  const output = ["(pass) kept [1.00ms]", "(fail) first [2.50ms]", "(fail) second", ""].join("\n");
  expect(failedTests(output)).toEqual(["first", "second"]);
});

// Kills: running a mutant that does not parse, which every test would fail for the wrong reason.
test("only mutants that parse as TypeScript are run", () => {
  expect(parses("export const a: number = 1;")).toBe(true);
  expect(parses("export const a: number = ;")).toBe(false);
});

// Kills: classifying by anything but the test exit code, leaving the mutation in the tree, or
// reporting an earlier run's failures as the evidence of a later one.
test("a failing test kills a mutant, a passing one lets it survive, and the file is restored", async () => {
  await inFixture(async (options) => {
    const path = join(options.root, "src/value.ts");
    expect(await runMutant("#1", base({}), options)).toEqual({
      id: "x-01",
      fix: "#1",
      outcome: "killed",
      timedOut: false,
      failed: ["answer"],
    });
    expect(await readFile(path, "utf8")).toBe(SOURCE);
    const comment = base({ id: "x-02", find: "// the answer", replace: "// an answer" });
    expect(await runMutant("#1", comment, options)).toEqual({
      id: "x-02",
      fix: "#1",
      outcome: "survived",
      timedOut: false,
      failed: [],
    });
    expect(await readFile(path, "utf8")).toBe(SOURCE);
  });
});

// Kills: running a stale, unparsable, Linux-only or equivalent mutant, or editing the file for one.
test("stale, invalid, Linux-only and equivalent mutants are recorded without a run", async () => {
  await inFixture(async (options) => {
    const path = join(options.root, "src/value.ts");
    const cases: [Mutant, string][] = [
      [base({ find: "= 7;" }), "stale"],
      [base({ replace: "= ;" }), "invalid"],
      [base({ linux: ["packages/backends/test/linux-real/a.test.ts"] }), "linux-only"],
      [base({ equivalent: "no behaviour change" }), "equivalent"],
    ];
    for (const [mutant, outcome] of cases) {
      expect(await runMutant("#1", mutant, options)).toMatchObject({ outcome });
      expect(await readFile(path, "utf8")).toBe(SOURCE);
    }
  });
});

// Kills: a list check that writes the tree or reports a stale or unparsable mutant as applicable.
test("the list check reports whether each mutant still applies, without writing", async () => {
  await inFixture(async (options) => {
    expect(await checkMutant(options.root, base({}))).toBe("ok");
    expect(await checkMutant(options.root, base({ find: "= 7;" }))).toBe("stale");
    expect(await checkMutant(options.root, base({ replace: "= ;" }))).toBe("invalid");
    expect(await readFile(join(options.root, "src/value.ts"), "utf8")).toBe(SOURCE);
  });
});

// Kills: accepting a test set that already fails unmutated, which would count every mutant as killed.
test("the baseline names test sets that fail without a mutation", async () => {
  await inFixture(async (options) => {
    const set: MutantSet = { fix: "#1", commit: "0", mutants: [base({})] };
    expect(await baselineFailures([set], options)).toEqual([]);
    await writeFile(join(options.root, "src/value.ts"), SOURCE.replace("42", "43"));
    expect(await baselineFailures([set], options)).toEqual(["value.test.ts"]);
  });
});

// Kills: ignoring the fix or id filters, or dropping the leading # from the fix match.
test("sets are selected by fix number and mutant id", () => {
  const sets: MutantSet[] = [
    { fix: "#1", commit: "a", mutants: [base({ id: "1-01" }), base({ id: "1-02" })] },
    { fix: "#2", commit: "b", mutants: [base({ id: "2-01" })] },
  ];
  expect(selectSets(sets, ["1"], []).map((set) => set.fix)).toEqual(["#1"]);
  expect(
    selectSets(sets, [], ["2-01", "1-02"]).flatMap((set) => set.mutants.map((m) => m.id)),
  ).toEqual(["1-02", "2-01"]);
  expect(selectSets(sets, [], [])).toHaveLength(2);
  expect(
    summarize([{ id: "1-01", fix: "#1", outcome: "killed", timedOut: false, failed: [] }]),
  ).toEqual([
    "#1: 1 mutants, 1 killed, 0 survived, 0 linux-only, 0 equivalent, 0 stale, 0 invalid",
  ]);
});

// Kills: a committed mutant list with duplicate ids, a mutant filed under another fix, or one that names no test.
test("the committed mutant list is well formed", () => {
  const ids = MUTANT_SETS.flatMap((set) => set.mutants.map((mutant) => mutant.id));
  expect(new Set(ids).size).toBe(ids.length);
  for (const set of MUTANT_SETS) {
    expect(set.commit).toMatch(/^[0-9a-f]{40}$/);
    for (const mutant of set.mutants) {
      expect(mutant.id.startsWith(`${set.fix.slice(1)}-`)).toBe(true);
      expect(mutant.file).toStartWith("packages/");
      expect(mutant.file).toContain("/src/");
      expect(mutant.tests.length + (mutant.linux?.length ?? 0)).toBeGreaterThan(0);
      expect(mutant.find).not.toBe(mutant.replace);
    }
  }
});
