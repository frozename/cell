import * as backends from "@cell/backends";
import { expect, test } from "bun:test";

// Type-only exports are erased at runtime, so this locks the value surface of the entry point.
// Kills: a runtime export of @cell/backends added, renamed or dropped without updating this list.
test("the @cell/backends entry point exports exactly this runtime surface", () => {
  expect(Object.keys(backends).sort()).toEqual([
    "BackendConfigError",
    "backendsForPlatform",
    "hostBackends",
    "protectedComponent",
  ]);
});
