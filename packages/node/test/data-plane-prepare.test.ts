import { expect, test } from "bun:test";

import { encode, exchange, lease, line, prepareArgs } from "./data-plane-fixtures.js";

// Kills: moving the tool check into the handler.
test("prepare refuses unverified Bun before calling its handler", async () => {
  const result = await exchange({
    command: "prepare",
    chunks: [encode(line("prepare", { ...prepareArgs, bun: "9.9.9" }))],
    record: lease,
  });
  expect(result.sshExit).toBe(69);
  expect(result.stderr).toContain("@@SANDBOX-ERR tool_missing ");
  expect(result.calls).not.toContain("handle prepare");
});
