import * as contract from "@cell/contract";
import { expect, test } from "bun:test";

import { execToken } from "./exec-token-fixture.js";

// Kills: dropping the root schema re-export or omitting an area from the barrel.
test("the package entry point exports schemas from every area", () => {
  for (const name of [
    "SandboxClassSchema",
    "AcquireResponseSchema",
    "SandboxClientClaimsV1Schema",
    "DataPlaneRequestSchema",
    "DataPlaneErrorSchema",
  ]) {
    expect(contract).toHaveProperty(name);
  }
});

// Kills: dropping the strict wire literals or letting the schema values drift from the original public API.
test("the schemas agree with the package's version and flavour API", () => {
  const flavour: contract.Flavour = contract.FlavourSchema.parse("darwin-native");
  const request: contract.Request<"hello" | "version"> = contract.HelloRequestSchema.parse({
    verb: "version",
    execToken,
    args: {},
  });
  expect(contract.FlavourSchema.options).toEqual([...contract.FLAVOURS]);
  expect(contract.isFlavour(flavour)).toBe(true);
  expect(request.verb).toBe("version");
  expect(contract.HelloResponseSchema.shape.contract.value).toBe(contract.CONTRACT_VERSION);
  expect(contract.SandboxOfferSchema.shape.contract.value).toBe(contract.CONTRACT_VERSION);
});
