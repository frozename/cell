import * as node from "@cell/node";
import { expect, test } from "bun:test";

// Type-only exports are erased at runtime, so this locks the value surface of the entry point.
// Kills: a runtime export of @cell/node added, renamed or dropped without updating this list.
test("the @cell/node entry point exports exactly this runtime surface", () => {
  expect(Object.keys(node).sort()).toEqual([
    "ClientContentStore",
    "ContentStoreRefusal",
    "LeaseStoreError",
    "NodeServiceError",
    "createAdmission",
    "createControlPlane",
    "createEd25519CredentialDecoder",
    "createEd25519CredentialVerifier",
    "createNodeService",
    "handleDataPlane",
  ]);
});
