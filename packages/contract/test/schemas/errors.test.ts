import * as contract from "@cell/contract";
import { expect, test } from "bun:test";

const invalidValues = [undefined, "other", { reason: "Draining", extra: true }];
const cases = [
  ["SandboxRefusalSchema", "ContractMismatch", invalidValues],
  ["NodeSandboxRefusalSchema", "Draining", [...invalidValues, "ContractMismatch"]],
  ["DeferReasonSchema", "disabled", [...invalidValues, "lease_invalid"]],
  ["DataPlaneErrorCodeSchema", "lease_invalid", [...invalidValues, "client_error"]],
] as const;

// Kills: widening any of the closed error sets, or accepting client-only ContractMismatch on the node wire.
test.each(cases)("%s is a closed string set", (name, valid, invalid) => {
  const schema = contract[name];
  const parsed: unknown = schema.safeParse(valid);
  expect(parsed).toEqual({ success: true, data: valid });
  for (const value of invalid) {
    expect(schema.safeParse(value).success).toBe(false);
  }
});

// Kills: decoupling SSH exit from the error code, dropping strictness, or accepting unsafe error messages.
test("data-plane error codes determine exit status and limit diagnostic text", () => {
  for (const [sshExit, codes] of [
    [65, ["reject", "lease_invalid", "quota"]],
    [69, ["unavailable", "tool_missing", "preempted"]],
  ] as const) {
    for (const code of codes) {
      const value = {
        code,
        sshExit,
        message: code === "lease_invalid" ? "Invalid lease" : "Operation refused",
      };
      const parsed: unknown = contract.DataPlaneErrorSchema.safeParse(value);
      expect(parsed).toEqual({
        success: true,
        data: value,
      });
      for (const invalid of [
        { ...value, message: undefined },
        { ...value, extra: 1 },
        { ...value, code: "transport" },
        { ...value, sshExit: sshExit === 65 ? 69 : 65 },
        { ...value, message: "" },
        { ...value, message: "bad\nline" },
        { ...value, message: "bad@@line" },
        { ...value, message: "é" },
        { ...value, message: "m".repeat(257) },
      ]) {
        expect(contract.DataPlaneErrorSchema.safeParse(invalid).success).toBe(false);
      }
    }
  }
  expect(
    contract.DataPlaneErrorSchema.safeParse({
      code: "lease_invalid",
      sshExit: 65,
      message: "Lease owner differs",
    }).success,
  ).toBe(false);
});
