export const PARSER_BRANCH_FILES = [
  "packages/executor/src/workspace/tar-reader.ts",
  "packages/executor/src/workspace/tar-fields.ts",
  "packages/executor/src/workspace/sync.ts",
  "packages/sdk/src/exit.ts",
  "packages/contract/src/rc-trailer.ts",
] as const;

export const PARSER_BRANCH_FILTER =
  /(?:^|\/)packages\/(?:executor\/src\/workspace\/(?:tar-reader|tar-fields|sync)|sdk\/src\/exit|contract\/src\/rc-trailer)\.ts$/;
