// Istanbul totals branches per file, so each row is a file-level figure. rc-trailer.ts also holds
// the trailer encoder: its row mixes encoder branches with those of the grammar parser.
export const PARSER_BRANCH_FILES = [
  "packages/executor/src/workspace/tar-reader.ts",
  "packages/executor/src/workspace/tar-fields.ts",
  "packages/executor/src/workspace/sync.ts",
  "packages/sdk/src/exit.ts",
  "packages/contract/src/rc-trailer.ts",
  "packages/contract/src/untrusted/json-reader.ts",
  "packages/contract/src/untrusted/json-string.ts",
  "packages/contract/src/untrusted/export-tar.ts",
] as const;

export const PARSER_BRANCH_FILTER =
  /(?:^|\/)packages\/(?:executor\/src\/workspace\/(?:tar-reader|tar-fields|sync)|sdk\/src\/exit|contract\/src\/(?:rc-trailer|untrusted\/(?:json-(?:reader|string)|export-tar)))\.ts$/;
