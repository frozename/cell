import { type ActionKeyInputs, deriveActionKey } from "@cell/executor";
import { expect, test } from "bun:test";

const base: ActionKeyInputs = {
  kind: "check",
  argv: ["bun", "test"],
  cwd: ".",
  env: { MODE: "ci", LANG: "C" },
  stdin: null,
  limits: { memGiB: 1, cpuPct: 100, pids: 10, timeoutS: 5, outputMaxBytes: 1000 },
  toolchain: { bun: "1.4.3", imageDigest: "sha256:" + "a".repeat(64), os: "linux", arch: "x64" },
  inputTreeDigest: "b".repeat(64),
};

function keyOf(overrides: Partial<ActionKeyInputs>): string | undefined {
  return deriveActionKey({ ...base, ...overrides });
}

// Kills: a changed domain tag, version, field order or framing that does not bump the key version.
test("the v1 action key is pinned", () => {
  expect(deriveActionKey(base)).toBe(
    "59f20ffb1d677db83dde8744bfa3204cd72a762815929b5e0aac2883b47549d9",
  );
});

// Kills: dropping any input from the key, so two runs that can differ share one cached result.
test.each<[string, Partial<ActionKeyInputs>]>([
  ["kind", { kind: "build" }],
  ["argv element", { argv: ["bun", "test", "--bail"] }],
  ["cwd", { cwd: "packages/a" }],
  ["env value", { env: { MODE: "local", LANG: "C" } }],
  ["env name", { env: { MODE: "ci", LANG: "C", TZ: "UTC" } }],
  ["empty stdin", { stdin: "" }],
  ["stdin bytes", { stdin: "aGk=" }],
  ["memory limit", { limits: { ...base.limits, memGiB: 2 } }],
  ["timeout", { limits: { ...base.limits, timeoutS: 6 } }],
  ["output cap", { limits: { ...base.limits, outputMaxBytes: 999 } }],
  ["optional disk limit", { limits: { ...base.limits, diskGiB: 1 } }],
  ["bun", { toolchain: { ...base.toolchain, bun: "1.4.4" } }],
  ["image", { toolchain: { ...base.toolchain, imageDigest: "sha256:" + "c".repeat(64) } }],
  ["os", { toolchain: { ...base.toolchain, os: "darwin" } }],
  ["arch", { toolchain: { ...base.toolchain, arch: "arm64" } }],
  ["input tree", { inputTreeDigest: "d".repeat(64) }],
])("a different %s gives a different key", (_name, overrides) => {
  const key = keyOf(overrides);
  expect(key).toMatch(/^[0-9a-f]{64}$/);
  expect(key).not.toBe(deriveActionKey(base));
});

// Kills: hashing the environment in insertion order instead of a canonical order.
test("environment order does not change the key", () => {
  expect(keyOf({ env: { LANG: "C", MODE: "ci" } })).toBe(deriveActionKey(base));
});

// Kills: concatenating fields without length and count framing.
test.each<[string, Partial<ActionKeyInputs>, Partial<ActionKeyInputs>]>([
  ["argv boundary", { argv: ["ab", "c"] }, { argv: ["a", "bc"] }],
  ["argv into cwd", { argv: ["bun", "test"], cwd: "x" }, { argv: ["bun", "test", "x"], cwd: "" }],
  ["env name into value", { env: { AB: "c" } }, { env: { A: "Bc" } }],
])("%s is unambiguous", (_name, left, right) => {
  expect(keyOf(left)).not.toBe(keyOf(right));
});

// Kills: deriving a key from a missing or malformed input instead of refusing to cache.
test.each<[string, Partial<ActionKeyInputs>]>([
  ["empty input digest", { inputTreeDigest: "" }],
  ["uppercase input digest", { inputTreeDigest: "B".repeat(64) }],
  ["short input digest", { inputTreeDigest: "b".repeat(63) }],
  ["empty bun", { toolchain: { ...base.toolchain, bun: "" } }],
  ["empty image", { toolchain: { ...base.toolchain, imageDigest: "" } }],
  ["empty os", { toolchain: { ...base.toolchain, os: "" } }],
  ["empty arch", { toolchain: { ...base.toolchain, arch: "" } }],
  ["non-finite limit", { limits: { ...base.limits, memGiB: Number.NaN } }],
])("%s gives no key", (_name, overrides) => {
  expect(keyOf(overrides)).toBeUndefined();
});
