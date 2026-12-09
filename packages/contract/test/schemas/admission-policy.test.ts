import { FLAVOUR_OS, FLAVOURS, isOfferedKind, SandboxKindSchema } from "@cell/contract";
import { expect, test } from "bun:test";

// Kills: mapping a backend by host OS instead of its sandbox OS, or omitting a contract flavour.
test("every advertised flavour has its sandbox OS", () => {
  expect(Object.keys(FLAVOUR_OS).sort()).toEqual([...FLAVOURS].sort());
  expect(FLAVOUR_OS).toEqual({
    "linux-container": "linux",
    "darwin-native": "darwin",
    "linux-guest": "linux",
    "darwin-vm": "darwin",
  });
});

// Kills: treating a reserved kind as offered or excluding a non-reserved kind.
test("the offered-kind helper uses the v1 kind policy", () => {
  expect(SandboxKindSchema.options.filter(isOfferedKind)).toEqual([
    "check",
    "build",
    "terminal",
    "scratch",
  ]);
});
