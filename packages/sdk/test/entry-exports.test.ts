import * as sdk from "@cell/sdk";
import { expect, test } from "bun:test";

// Type-only exports are erased at runtime, so this locks the value surface of the entry point.
// Kills: a runtime export of @cell/sdk added, renamed or dropped without updating this list.
test("the @cell/sdk entry point exports exactly this runtime surface", () => {
  expect(Object.keys(sdk).sort()).toEqual([
    "ContractMismatchError",
    "DeferError",
    "acquire",
    "applyWriteBack",
    "assertContractMatch",
    "buildAcquire",
    "buildCliAcquire",
    "buildCliExec",
    "buildDataRequest",
    "createClassSelector",
    "createClientDependencies",
    "createControlClient",
    "createExchangeConnect",
    "createTerminalSanitizer",
    "decodeWireJson",
    "exportVerbsAvailable",
    "interpretExit",
    "interpretRunner",
    "isNodeTimeout",
    "mapCliClass",
    "parseAcquire",
    "parseHello",
    "parseOffer",
    "prepareArchive",
    "runClient",
    "runClientOutcome",
    "runWithCandidates",
  ]);
});
