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

// Kills: emitting incorrect ERR spacing, delimiters or status, including at the message limit.
test("the ERR encoder round-trips each code with byte-exact framing", () => {
  expect(contract).toHaveProperty("encodeDataPlaneError");
  const cases: contract.DataPlaneError[] = [
    { code: "reject", sshExit: 65, message: "!" },
    { code: "quota", sshExit: 65, message: "~".repeat(256) },
    { code: "lease_invalid", sshExit: 65, message: "Invalid lease" },
    { code: "unavailable", sshExit: 69, message: "Unavailable" },
    { code: "tool_missing", sshExit: 69, message: "Tool missing" },
    { code: "preempted", sshExit: 69, message: "Lease preempted" },
  ];
  for (const error of cases) {
    const encoded = contract.encodeDataPlaneError(error);
    expect(encoded).toEqual({
      line: `@@SANDBOX-ERR ${error.code} ${error.message}@@\n`,
      sshExit: error.sshExit,
    });
    expect(contract.decodeDataPlaneError(encoded.line, encoded.sshExit)).toEqual(error);
  }
});

// Kills: bypassing the error schema and interpolating an invalid message, status or code into stderr.
test("the ERR encoder rejects input outside the error schema", () => {
  expect(contract).toHaveProperty("encodeDataPlaneError");
  const encode = (value: unknown): unknown =>
    contract.encodeDataPlaneError(value as contract.DataPlaneError);
  const reject = { code: "reject", sshExit: 65, message: "Bad request" };
  for (const message of ["", "x".repeat(257), "é", "\r", "\n", "x@@y", "sandbox-exec: x"]) {
    expect(() => encode({ ...reject, message })).toThrow();
  }
  expect(() => encode({ ...reject, sshExit: 69 })).toThrow();
  expect(() => encode({ ...reject, code: "lease_invalid" })).toThrow();
  expect(() => encode({ ...reject, code: "other" })).toThrow();
});
