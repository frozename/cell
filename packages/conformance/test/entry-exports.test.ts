import * as conformance from "@cell/conformance";
import { expect, test } from "bun:test";

// Type-only exports are erased at runtime, so this locks the value surface of the entry point.
// Kills: a runtime export of @cell/conformance added, renamed or dropped without updating this list.
test("the @cell/conformance entry point exports exactly this runtime surface", () => {
  expect(Object.keys(conformance).sort()).toEqual([
    "SUITE_CONTRACT",
    "checkExitTable",
    "checkHello",
    "checkSchemaRoundTrips",
    "runNodeConformance",
    "validateSchemaWire",
  ]);
});
