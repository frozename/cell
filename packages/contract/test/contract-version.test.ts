import {
  CONTRACT_VERSION,
  DATA_PLANE_PROTOCOL,
  FLAVOURS,
  isContractVersion,
  isFlavour,
} from "@cell/contract";
import { expect, test } from "bun:test";

// Kills: a silent contract bump without updating docs/contracts and the conformance suites.
test("implements sandbox contract v1", () => {
  expect(CONTRACT_VERSION).toBe("v1");
});

// Kills: dropping the package-entry export of the data-plane protocol, or changing the number without a contract bump.
test("exports the data-plane protocol number", () => {
  expect(DATA_PLANE_PROTOCOL).toBe(3);
});

// Kills: isContractVersion accepting any non-empty string, or a prefix such as "v10".
test("accepts only the implemented contract version", () => {
  expect(isContractVersion("v1")).toBe(true);
  expect(isContractVersion("v10")).toBe(false);
  expect(isContractVersion("v2")).toBe(false);
  expect(isContractVersion("")).toBe(false);
});

// Kills: admitting a minor level such as "v1.1", which ADR 0013 rules out, or matching it as v1 by prefix.
test("has no minor contract level", () => {
  expect(isContractVersion("v1.1")).toBe(false);
  expect(isContractVersion("v1.")).toBe(false);
  expect(isContractVersion("v1 ")).toBe(false);
});

// Kills: a flavour added or dropped without a contract version bump.
test("offers exactly the four v1 flavours", () => {
  expect(FLAVOURS).toEqual(["linux-container", "darwin-native", "linux-guest", "darwin-vm"]);
});

// Kills: isFlavour matching by substring or case-insensitively.
test("recognises flavours by exact name only", () => {
  expect(isFlavour("linux-container")).toBe(true);
  expect(isFlavour("linux")).toBe(false);
  expect(isFlavour("Linux-Container")).toBe(false);
});
