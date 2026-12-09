import { checkSchemaRoundTrips, validateSchemaWire } from "@cell/conformance";
import { expect, test } from "bun:test";

// Kills: rejecting a valid schema example or accepting an invalid example.
test("validates the canonical schema corpus", () => {
  expect(checkSchemaRoundTrips({ roundTrip: validateSchemaWire })).toEqual([]);
});

// Kills: accepting a validation-free identity adapter.
test("rejects an identity adapter", () => {
  expect(
    checkSchemaRoundTrips({ roundTrip: (_kind, text) => text }).some(({ check }) =>
      check.endsWith(".negative"),
    ),
  ).toBe(true);
});
