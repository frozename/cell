// Runtime preload owned by scripts/parser-branch-coverage.ts. Bun 1.4.3 coverage
// emits line and function records only, so the seven files that hold the
// hostile-input parsers are instrumented whole with Istanbul as Bun loads them.
// TypeScript is erased before instrumentation, so branch coordinates describe
// the JavaScript Bun executes; any future floor must consume this same
// measurement rather than mixing tools. The preload writes one fragment per test
// process; the runner owns merging and reporting.
import { plugin } from "bun";
import { afterAll } from "bun:test";
import { createInstrumenter } from "istanbul-lib-instrument";
import { writeFileSync } from "node:fs";
import { ModuleKind, ScriptTarget, transpileModule } from "typescript";

import { PARSER_BRANCH_FILTER } from "./parser-branch-coverage-targets.js";

const COVERAGE_VARIABLE = "__cellParserCoverage";

function instrument(source: string, path: string): string {
  const transpiled = transpileModule(source, {
    compilerOptions: {
      module: ModuleKind.ES2022,
      target: ScriptTarget.ES2022,
    },
    fileName: path,
  });
  return createInstrumenter({
    autoWrap: true,
    compact: false,
    coverageGlobalScope: "globalThis",
    coverageGlobalScopeFunc: false,
    coverageVariable: COVERAGE_VARIABLE,
    esModules: true,
  }).instrumentSync(transpiled.outputText, path);
}

plugin({
  name: "cell-parser-branch-coverage",
  setup(build) {
    build.onLoad({ filter: PARSER_BRANCH_FILTER }, async ({ path }) => ({
      contents: instrument(await Bun.file(path).text(), path),
      loader: "js",
    }));
  },
});

const output = process.env["CELL_PARSER_COVERAGE_OUTPUT"];
if (output === undefined || output === "") {
  throw new Error("CELL_PARSER_COVERAGE_OUTPUT must name the coverage fragment path");
}

// bun test does not fire process exit hooks; afterAll is the end-of-file hook
// its preload can rely on. The runner starts exactly one test file per process.
afterAll(() => {
  const coverage = (globalThis as unknown as Record<string, unknown>)[COVERAGE_VARIABLE];
  if (coverage !== undefined) {
    writeFileSync(output, JSON.stringify(coverage));
  }
});
