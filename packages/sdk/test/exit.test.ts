import * as sdk from "@cell/sdk";
import { expect, test } from "bun:test";

// Kills: omitting the exit interpreter from the SDK.
test("exports the exit interpreter", () => {
  expect(Reflect.get(sdk, "interpretExit")).toBeFunction();
});
