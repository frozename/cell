import { checkHello, SUITE_CONTRACT } from "@cell/conformance";
import { CONTRACT_VERSION } from "@cell/contract";
import { expect, test } from "bun:test";

// Kills: the suite pinned to a contract version other than the one the contract package exports.
test("verifies the current contract version", () => {
  expect(SUITE_CONTRACT).toBe(CONTRACT_VERSION);
});

// Kills: checkHello reporting violations for a conforming answer.
test("passes a conforming hello answer", () => {
  expect(checkHello({ contract: CONTRACT_VERSION, flavour: "linux-container" })).toEqual([]);
});

// Kills: checkHello skipping the contract check.
test("flags a hello answer on another contract", () => {
  const violations = checkHello({ contract: "v9", flavour: "linux-container" });
  expect(violations.map((violation) => violation.check)).toEqual(["hello.contract"]);
});

// Kills: checkHello skipping the flavour check.
test("flags a hello answer with an unknown flavour", () => {
  const violations = checkHello({ contract: CONTRACT_VERSION, flavour: "bare-metal" });
  expect(violations.map((violation) => violation.check)).toEqual(["hello.flavour"]);
});
