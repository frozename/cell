import { expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execPath, kill } from "node:process";

import type { Mutant, MutantSet } from "../scripts/mutants/types.js";

import { MUTANT_SETS } from "../scripts/mutants/index.js";
import {
  applyMutant,
  baselineFailures,
  checkMutant,
  failedTests,
  failures,
  groupAlreadyGone,
  parses,
  type PassOptions,
  runMutant,
  runTests,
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

// A test that records its pid and outlives any signal the pass gets while it runs.
const SLOW_TEST = [
  'import { test } from "bun:test";',
  'import { writeFile } from "node:fs/promises";',
  'import { pid } from "node:process";',
  'test("slow", async () => {',
  '  await writeFile("scratch/test.pid", String(pid));',
  "  await Bun.sleep(60_000);",
  "}, 120_000);",
  "",
].join("\n");

// A test that leaves a child behind that ignores SIGTERM, as a busy loop under test can.
const LEAK_TEST = [
  'import { test } from "bun:test";',
  'import { writeFile } from "node:fs/promises";',
  'test("leaks", async () => {',
  '  const child = Bun.spawn(["/bin/sh", "-c", \'trap "" TERM; while :; do sleep 0.1; done\'], {',
  '    stdout: "ignore",',
  "  });",
  "  child.unref();",
  '  await writeFile("scratch/leak.pid", String(child.pid));',
  "});",
  "",
].join("\n");

/**
 * A test that ignores the mutant and counts its own runs in the scratch directory: it fails on
 * the runs in `failOn` and hangs on the runs in `hangOn`, as a test that is flaky under load can.
 */
function countedTest(
  name: string,
  { failOn = [], hangOn = [] }: { failOn?: readonly number[]; hangOn?: readonly number[] },
): string {
  const counter = JSON.stringify(`scratch/${name}.runs`);
  return [
    'import { expect, test } from "bun:test";',
    'import { readFile, writeFile } from "node:fs/promises";',
    `test(${JSON.stringify(name)}, async () => {`,
    `  const runs = Number(await readFile(${counter}, "utf8").catch(() => "0")) + 1;`,
    `  await writeFile(${counter}, String(runs));`,
    `  if (${JSON.stringify(hangOn)}.includes(runs)) await Bun.sleep(60_000);`,
    `  expect(${JSON.stringify(failOn)}.includes(runs)).toBe(false);`,
    "}, 120_000);",
    "",
  ].join("\n");
}

async function runsOf(options: PassOptions, name: string): Promise<number> {
  return Number(await readFile(join(options.scratch, `${name}.runs`), "utf8").catch(() => "0"));
}

const RUNNER = join(import.meta.dir, "../scripts/mutation-pass.ts");
const SIGNAL_EXIT = { SIGHUP: 129, SIGINT: 130, SIGTERM: 143 } as const;

async function readWhenWritten(path: string): Promise<string> {
  const deadline = Date.now() + 60_000;
  let text = "";
  while (text === "" && Date.now() < deadline) {
    await Bun.sleep(50);
    text = await readFile(path, "utf8").catch(() => "");
  }
  return text;
}

function running(pid: number): boolean {
  try {
    kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function exitedWithin(pid: number, ms: number): Promise<boolean> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    try {
      kill(pid, 0);
    } catch {
      return true;
    }
    await Bun.sleep(50);
  }
  return false;
}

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

// Kills: reading a header as a file only without the `::group::` bun prints under GitHub Actions,
// which reruns every test file of a failed run instead of the one that failed.
test("a failure is placed under its file with or without a workflow group header", () => {
  const output = [
    "::group::a.test.ts:",
    "(fail) first",
    "::endgroup::",
    "b.test.ts:",
    "(fail) second",
  ];
  expect(failures(output.join("\n"))).toEqual([
    { file: "a.test.ts", name: "first" },
    { file: "b.test.ts", name: "second" },
  ]);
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

// Kills: counting one failed run as a kill, accepting a different test's failure as the
// confirmation, skipping the unmutated rerun, or rerunning test files that did not fail.
test.each([
  ["fails once", "unconfirmed", { failOn: [1] }],
  ["fails with and without the mutant", "unconfirmed", { failOn: [1, 2, 3] }],
  ["fails twice with the mutant only", "killed", { failOn: [1, 2] }],
] as const)(
  "a test that %s leaves the mutant %s",
  async (_, outcome, runs) => {
    await inFixture(async (options) => {
      await writeFile(join(options.root, "flaky.test.ts"), countedTest("flaky", runs));
      await writeFile(join(options.root, "steady.test.ts"), countedTest("steady", {}));
      const mutant = base({ tests: ["flaky.test.ts", "steady.test.ts"] });
      const result = await runMutant("#1", mutant, options);
      expect(result).toMatchObject({ outcome, timedOut: false, failed: ["flaky"] });
      expect(await runsOf(options, "steady")).toBe(1);
      expect(await readFile(join(options.root, "src/value.ts"), "utf8")).toBe(SOURCE);
    });
  },
  60_000,
);

// Kills: confirming a kill when the second run fails a test other than the one the first failed.
test("a kill needs the same test to fail in both runs with the mutant", async () => {
  await inFixture(async (options) => {
    await writeFile(join(options.root, "first.test.ts"), countedTest("first", { failOn: [1] }));
    await writeFile(join(options.root, "second.test.ts"), countedTest("second", { failOn: [2] }));
    const mutant = base({ tests: ["first.test.ts", "second.test.ts"] });
    expect(await runMutant("#1", mutant, options)).toMatchObject({ outcome: "unconfirmed" });
  });
}, 60_000);

// Kills: counting a single timed-out run as a kill, which a slow host alone can cause, or counting
// a hang that also happens without the mutant.
test.each([
  ["hangs once", "unconfirmed", { hangOn: [1] }],
  ["hangs with and without the mutant", "unconfirmed", { hangOn: [1, 2, 3] }],
  ["hangs twice with the mutant only", "killed", { hangOn: [1, 2] }],
] as const)(
  "a test run that %s leaves the mutant %s",
  async (_, outcome, runs) => {
    await inFixture(async (options) => {
      await writeFile(join(options.root, "slow.test.ts"), countedTest("slow", runs));
      const mutant = base({ tests: ["slow.test.ts"] });
      const result = await runMutant("#1", mutant, { ...options, timeoutMs: 4_000 });
      expect(result).toMatchObject({ outcome, timedOut: true, failed: [] });
      expect(await readFile(join(options.root, "src/value.ts"), "utf8")).toBe(SOURCE);
    });
  },
  60_000,
);

// Kills: leaving the mutation in the tree, or its test run alive, when the pass is stopped by a
// signal other than an interrupt from the terminal.
test.each(Object.keys(SIGNAL_EXIT) as (keyof typeof SIGNAL_EXIT)[])(
  "a pass stopped by %s restores the file and stops the test run",
  async (signal) => {
    await inFixture(async (options) => {
      await writeFile(join(options.root, "slow.test.ts"), SLOW_TEST);
      const mutant = JSON.stringify(base({ tests: ["slow.test.ts"] }));
      const driver = [
        `import { restoreOnSignal, runMutant } from ${JSON.stringify(RUNNER)};`,
        "restoreOnSignal();",
        `await runMutant("#1", ${mutant}, ${JSON.stringify(options)});`,
        "",
      ].join("\n");
      await writeFile(join(options.root, "driver.ts"), driver);
      const pass = Bun.spawn([execPath, join(options.root, "driver.ts")], {
        cwd: options.root,
        stdin: "ignore",
        stdout: "ignore",
        stderr: "ignore",
      });
      const testPid = Number(await readWhenWritten(join(options.scratch, "test.pid")));
      expect(await readFile(join(options.root, "src/value.ts"), "utf8")).not.toBe(SOURCE);
      pass.kill(signal);
      expect(await pass.exited).toBe(SIGNAL_EXIT[signal]);
      expect(await readFile(join(options.root, "src/value.ts"), "utf8")).toBe(SOURCE);
      expect(await exitedWithin(testPid, 10_000)).toBe(true);
    });
  },
  120_000,
);

// Kills: leaving a test's child running after its test run ends, where it would load every later
// run of the pass and could turn a timing-sensitive test into a false kill.
test("a test run stops the processes it leaves behind", async () => {
  await inFixture(async (options) => {
    await writeFile(join(options.root, "leak.test.ts"), LEAK_TEST);
    const run = await runTests(options.root, ["leak.test.ts"], options);
    const leaked = Number(await readFile(join(options.scratch, "leak.pid"), "utf8"));
    try {
      expect(run).toEqual({ code: 0, timedOut: false, failed: [], failedFiles: [] });
      expect(await exitedWithin(leaked, 2_000)).toBe(true);
    } finally {
      if (running(leaked)) kill(leaked, "SIGKILL");
    }
  });
}, 30_000);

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

// Kills: accepting a test set that already fails unmutated, which would count every mutant as
// killed, or reporting a failed baseline without the tests that failed in it.
test("the baseline names test sets that fail without a mutation, and their failed tests", async () => {
  await inFixture(async (options) => {
    const set: MutantSet = { fix: "#1", commit: "0", mutants: [base({})] };
    expect(await baselineFailures([set], options)).toEqual([]);
    await writeFile(join(options.root, "src/value.ts"), SOURCE.replace("42", "43"));
    expect(await baselineFailures([set], options)).toEqual(["value.test.ts (failed: answer)"]);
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
    "#1: 1 mutants, 1 killed, 0 survived, 0 unconfirmed, 0 linux-only, 0 equivalent, 0 stale, 0 invalid",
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

// Kills: aborting the pass when a finished test run's process group can no longer be signalled,
// because its processes are gone (ESRCH) or none left in it is this user's (EPERM), or ignoring
// any other failure to stop the group.
test("a test run's group that is gone or no longer this user's needs no stop", () => {
  const failure = (code: string): Error => Object.assign(new Error(code), { code });
  expect(groupAlreadyGone(failure("ESRCH"))).toBe(true);
  expect(groupAlreadyGone(failure("EPERM"))).toBe(true);
  expect(groupAlreadyGone(failure("EINVAL"))).toBe(false);
  expect(groupAlreadyGone("ESRCH")).toBe(false);
});
