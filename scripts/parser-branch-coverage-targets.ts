export const PARSER_BRANCH_FILES = [
  "packages/executor/src/workspace/tar-reader.ts",
  "packages/executor/src/workspace/tar-fields.ts",
  "packages/executor/src/workspace/sync.ts",
  "packages/sdk/src/exit.ts",
] as const;

export const COVERAGE_TEST_GLOBS = [
  "packages/executor/test/**/*.test.ts",
  "packages/sdk/test/**/*.test.ts",
] as const;

export const PARSER_BRANCH_FILTER =
  /(?:^|\/)packages\/(?:executor\/src\/workspace\/(?:tar-reader|tar-fields|sync)|sdk\/src\/exit)\.ts$/;
