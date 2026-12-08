import { CONTRACT_VERSION } from "@cell/contract";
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
