import * as sdk from "@cell/sdk";
import { expect, test } from "bun:test";

// Kills: omitting the exit interpreter from the SDK.
test("exports the exit interpreter", () => {
  expect(Reflect.get(sdk, "interpretExit")).toBeFunction();
});

// Kills: accepting a timeout candidate without an authoritative RC trailer.
test("rejects a trailerless timeout candidate", () => {
  expect(
    sdk.isNodeTimeout(124, "sandbox-exec: bun timed out after 300s\n", ["bun", "test"], 300),
  ).toEqual({ kind: "transport-error", reason: "invalid RC trailer" });
});
