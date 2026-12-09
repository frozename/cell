import { backendsForPlatform } from "@cell/backends";
import { expect, test } from "bun:test";

function flavours(platform: string): readonly string[] {
  return backendsForPlatform(platform, { imageAllowlist: [], envAllowlist: [] }).map(
    (backend) => backend.flavour,
  );
}

// Kills: a Linux host offering a macOS flavour, or losing the container flavour.
test("a Linux host offers only the container flavour", () => {
  expect(flavours("linux")).toEqual(["linux-container"]);
});

// Kills: a macOS host offering linux-container natively instead of through the guest VM.
test("a macOS host offers native, Linux-guest and macOS-VM flavours", () => {
  expect(flavours("darwin")).toEqual(["darwin-native", "linux-guest", "darwin-vm"]);
});

// Kills: an unsupported platform (for example win32) falling through to a real backend.
test("an unsupported platform offers nothing", () => {
  expect(flavours("win32")).toEqual([]);
});

// Kills: a backend that is not implemented yet probing available and being selected.
test("backends that have not landed probe unavailable", async () => {
  const probes = await Promise.all(
    [
      ...backendsForPlatform("linux", { imageAllowlist: [], envAllowlist: [] }),
      ...backendsForPlatform("darwin", { imageAllowlist: [], envAllowlist: [] }),
    ].map(async (backend) => await backend.probe()),
  );
  expect(probes.every((probe) => !probe.available)).toBe(true);
});
