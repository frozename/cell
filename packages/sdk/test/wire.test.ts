import {
  ContractMismatchError,
  isNodeTimeout,
  mapCliClass,
  parseHello,
  parseOffer,
} from "@cell/sdk";
import { expect, test } from "bun:test";

// Kills: decoding a version-mismatched response strictly before identifying contract drift.
test("reports contract drift before schema errors", () => {
  expect(() => parseHello({ contract: "v2", protocol: 3, extra: true })).toThrow(
    ContractMismatchError,
  );
  expect(() => parseOffer({ contract: "v2", extra: true })).toThrow(ContractMismatchError);
});

// Kills: accepting an extra field after the version check.
test("strictly decodes hello after checking versions", () => {
  expect(() => parseHello({ contract: "v1", protocol: 3, extra: true })).toThrow();
  expect(() => parseHello({ contract: "v1", protocol: 4 })).toThrow();
});

// Kills: accepting a marker with different bytes, no terminating LF, or the wrong exit code.
test("checks node timeout bytes and exit code", () => {
  const argv: [string, ...string[]] = ["bun", "test"];
  expect(isNodeTimeout(124, "sandbox-exec: bun timed out after 300s\n", argv, 300)).toBe(true);
  expect(isNodeTimeout(124, "sandbox-exec: bun timed out after 301s\n", argv, 300)).toBe(false);
  expect(isNodeTimeout(124, "sandbox-exec: bun timed out after 300s", argv, 300)).toBe(false);
  expect(isNodeTimeout(1, "sandbox-exec: bun timed out after 300s\n", argv, 300)).toBe(false);
});

// Kills: substituting incorrect class defaults or failing to clamp the timeout.
test("maps the fixed CLI class fields", () => {
  expect(mapCliClass("test")).toEqual({
    kind: "check",
    class: "check-m",
    ttlS: 900,
    priority: 3,
    preemptible: true,
    waitMs: 5000,
    timeoutS: 300,
  });
  expect(mapCliClass("build", 700, 500)).toEqual({
    kind: "build",
    class: "build-m",
    ttlS: 1800,
    priority: 2,
    preemptible: true,
    waitMs: 5000,
    timeoutS: 500,
  });
  expect(mapCliClass("lint").timeoutS).toBe(600);
  expect(mapCliClass("typecheck").timeoutS).toBe(600);
  expect(() => mapCliClass("test", 0)).toThrow();
});
