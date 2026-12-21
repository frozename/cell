import { CONTRACT_VERSION, DATA_PLANE_PROTOCOL } from "@cell/contract";
import { assertContractMatch, ContractMismatchError } from "@cell/sdk";
import { expect, test } from "bun:test";

// Kills: the client accepting a node that reports the same contract (a false mismatch).
test("accepts a node on the client's contract version", () => {
  expect(assertContractMatch(CONTRACT_VERSION)).toBe(CONTRACT_VERSION);
});

// Kills: the client running work on a node that speaks another contract (fail-open drift).
test("refuses a node on another contract version", () => {
  expect(() => assertContractMatch("v2")).toThrow(ContractMismatchError);
});

// Kills: a mismatch error that drops the reported version, leaving drift undiagnosable.
test("names both versions in the mismatch error", () => {
  const error = new ContractMismatchError("v2");
  expect(error.expected).toBe(CONTRACT_VERSION);
  expect(error.received).toBe("v2");
  expect(error.message).toContain("v2");
});

// Kills: deriving kind from anything but the expected value, so an explicit protocol number is reported as a version drift.
test("infers a shape mismatch from a numeric expected protocol", () => {
  const error = new ContractMismatchError(4, DATA_PLANE_PROTOCOL);
  expect(error.kind).toBe("shape");
  expect(error.expected).toBe(DATA_PLANE_PROTOCOL);
  expect(error.received).toBe(4);
});

// Kills: an implicit default expected that is tagged shape, or a string contract expected that is tagged shape.
test("infers a version mismatch from the default and from a string contract expected", () => {
  expect(new ContractMismatchError("v2").kind).toBe("version");
  expect(new ContractMismatchError("v2", CONTRACT_VERSION).kind).toBe("version");
});

// Kills: inferring kind from the received type, so a numeric received value under the default contract is tagged shape.
test("keeps a numeric received value under the default contract a version mismatch", () => {
  const error = new ContractMismatchError(2);
  expect(error.kind).toBe("version");
  expect(error.expected).toBe(CONTRACT_VERSION);
  expect(error.received).toBe(2);
});
