import { expect, test } from "bun:test";

import { CONTRACT_VERSION } from "../src/index.ts";

// Kills: a silent contract bump without updating docs/contracts and the conformance suites.
test("implements sandbox contract v1", () => {
  expect(CONTRACT_VERSION).toBe("v1");
});
