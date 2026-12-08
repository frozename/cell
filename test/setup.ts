// Preloaded by every bunfig.toml. Refuses an unpinned Bun, points the runtime at
// a throwaway state root so no test can touch the operator's real ~/.cell (and
// removes it afterwards), and fails any test that makes no assertion.
import { afterAll, beforeEach, expect } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { assertPinnedBun } from "../scripts/bun-version.js";

await assertPinnedBun(resolve(import.meta.dir, ".."));

const root = mkdtempSync(join(tmpdir(), "cell-test-"));
process.env["CELL_ROOT"] = root;

beforeEach(() => {
  expect.hasAssertions();
});

afterAll(() => {
  rmSync(root, { force: true, recursive: true });
});
