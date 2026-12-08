import { resolveRoot } from "@cell/executor";
import { expect, test } from "bun:test";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

// Kills: the test preload no longer isolating CELL_ROOT, so tests write the operator's real state root.
test("tests resolve the state root to a throwaway directory", () => {
  const root = resolveRoot();
  expect(root).not.toBe(join(homedir(), ".cell"));
  expect(root.startsWith(tmpdir())).toBe(true);
});
