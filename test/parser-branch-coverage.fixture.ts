import { isNodeTimeout } from "@cell/sdk";
import { expect, test } from "bun:test";

// Kills: accepting a timeout candidate without its authoritative RC trailer.
test("exercises the exit parser for branch coverage measurement", () => {
  expect(
    isNodeTimeout(124, "sandbox-exec: bun timed out after 300s\n", ["bun", "test"], 300),
  ).toEqual({ kind: "transport-error", reason: "invalid RC trailer" });
});
