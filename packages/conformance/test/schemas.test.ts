import { checkSchemaRoundTrips, validateSchemaWire } from "@cell/conformance";
import { decodeWireJson } from "@cell/sdk";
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

// Kills: ignoring nested toolchain contents in hello responses.
test("detects a shallow hello validator", () => {
  const violations = checkSchemaRoundTrips({
    roundTrip: (kind, text) => {
      if (kind !== "hello.response") return validateSchemaWire(kind, text);
      const value = decodeWireJson(text);
      if (typeof value === "object" && value !== null && "toolchains" in value) {
        const shallow = { ...value, toolchains: { bun: [] } };
        validateSchemaWire(kind, JSON.stringify(shallow));
        return text;
      }
      return validateSchemaWire(kind, text);
    },
  });
  expect(violations.some(({ check }) => check === "schema.hello.response.negative")).toBe(true);
});

// Kills: rejecting the run alias of exec.
test("detects an adapter rejecting run", () => {
  const violations = checkSchemaRoundTrips({
    roundTrip: (kind, text) => {
      if (text.includes('"verb":"run"')) throw new Error("run rejected");
      return validateSchemaWire(kind, text);
    },
  });
  expect(violations.some(({ check }) => check.endsWith(".positive"))).toBe(true);
});

// Kills: accepting unknown fields on empty requests or malformed sync-out variants.
test("detects lax empty requests and sync-out variants", () => {
  const violations = checkSchemaRoundTrips({
    roundTrip: (kind, text) => {
      if (
        ["offer.request", "list.request", "events.request"].includes(kind) &&
        text === '{"extra":true}'
      )
        return text;
      if (
        kind === "sync-out.response" &&
        (text.includes('"bytes":"bad"') ||
          text.includes('"refused":[]') ||
          (text.includes('"git-bundle"') && !text.includes('"head"')))
      )
        return text;
      return validateSchemaWire(kind, text);
    },
  });
  for (const kind of ["offer.request", "list.request", "events.request", "sync-out.response"])
    expect(violations.some(({ check }) => check === `schema.${kind}.negative`)).toBe(true);
});

// Kills: checking only that lease lists are arrays.
test("detects an array-only lease validator", () => {
  const violations = checkSchemaRoundTrips({
    roundTrip: (kind, text) =>
      kind === "list.response" && Array.isArray(decodeWireJson(text))
        ? text
        : validateSchemaWire(kind, text),
  });
  expect(violations.some(({ check }) => check === "schema.list.response.negative")).toBe(true);
});
