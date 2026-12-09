import { checkHello, SUITE_CONTRACT } from "@cell/conformance";
import { CONTRACT_VERSION } from "@cell/contract";
import { expect, test } from "bun:test";

const hello = {
  protocol: 3,
  contract: CONTRACT_VERSION,
  flavour: "linux-container",
  toolchains: { bun: [] },
  root: "/",
  verbs: ["hello"],
};
// Kills: pinning the suite to a different version or rejecting a valid hello.
test("accepts a conforming hello", () => {
  expect(SUITE_CONTRACT).toBe(CONTRACT_VERSION);
  expect(checkHello(hello)).toEqual([]);
});
// Kills: accepting malformed or unsupported discovery replies.
test("rejects malformed hello answers", () => {
  for (const answer of [
    { ...hello, protocol: 4 },
    { ...hello, protocol: undefined },
    { ...hello, root: "relative" },
    { ...hello, verbs: ["hello", "hello"] },
    { ...hello, toolchains: {} },
    { ...hello, extra: true },
    { ...hello, contract: "v2" },
  ]) {
    expect(checkHello(answer).length).toBeGreaterThan(0);
  }
});
