import * as contract from "@cell/contract";
import { expect, test } from "bun:test";

// Kills: choosing the last of two ERR lines or accepting a final ERR after a contradictory protocol line.
test("the ERR decoder accepts only one authoritative final line", () => {
  expect(contract).toHaveProperty("decodeDataPlaneError");
  const error = "@@SANDBOX-ERR lease_invalid Invalid lease@@\n";
  const limit = "@@SANDBOX-OUTPUT-LIMIT@@\n";
  const valid = { code: "lease_invalid", sshExit: 65, message: "Invalid lease" } as const;
  expect(contract.decodeDataPlaneError(error, 65)).toEqual(valid);
  expect(contract.decodeDataPlaneError("\\" + error + limit + error, 65)).toEqual(valid);
  for (const stderr of [
    error + error,
    error + "trailing\n",
    limit + limit + error,
    limit + "child\n" + error,
    "@@SANDBOX-RC 65 0 0 0@@\n" + error,
    "sandbox-exec: bun timed out after 1s\n" + error,
    error.slice(0, -1),
    error.replace("Invalid lease", "Lease " + "ended"),
    error.replace("Invalid lease", "testhost-run: text"),
  ]) {
    expect(contract.decodeDataPlaneError(stderr, 65)).toBeUndefined();
  }
  expect(contract.decodeDataPlaneError(error, 69)).toBeUndefined();
  expect(contract.decodeDataPlaneError("@@SANDBOX-ERR preempted Preempted@@\n", 69)).toEqual({
    code: "preempted",
    sshExit: 69,
    message: "Preempted",
  });
});
