import {
  type ActionKeyInputs,
  deriveActionKey,
  deriveInputTreeDigest,
  type InspectedEntry,
  WorkPacer,
} from "@cell/executor";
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
  scope: "client-a",
  dependencies: null,
};

const view = {
  namespace: "ns",
  cacheKey: "e".repeat(64),
  manifestSha256: "c".repeat(64),
  members: ["packages/a", "packages/b"],
};

function keyOf(overrides: Partial<ActionKeyInputs>): string | undefined {
  return deriveActionKey({ ...base, ...overrides });
}

// Kills: a changed domain tag, version, field order or framing that does not bump the key version.
test("the v2 action key is pinned", () => {
  expect(deriveActionKey(base)).toBe(
    "1a7bf298c30983e9844aafecb7398f4c65f2092e9bdf65bfdb84bde36ef4ce6c",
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
  ["scope", { scope: "client-b" }],
  ["mounted dependency view", { dependencies: view }],
  ["dependency namespace", { dependencies: { ...view, namespace: "other" } }],
  ["dependency cache key", { dependencies: { ...view, cacheKey: "f".repeat(64) } }],
  ["dependency members", { dependencies: { ...view, members: ["packages/a"] } }],
])("a different %s gives a different key", (_name, overrides) => {
  const key = keyOf(overrides);
  expect(key).toMatch(/^[0-9a-f]{64}$/);
  expect(key).not.toBe(deriveActionKey(base));
});

// Kills: keying the dependency view by its prepare inputs alone, so a refill that recorded different
// content under the same prepare key reuses a pass recorded against the earlier fill.
test("a different recorded manifest under the same prepare key gives a different key", () => {
  const refilled = keyOf({ dependencies: { ...view, manifestSha256: "f".repeat(64) } });
  expect(refilled).toMatch(/^[0-9a-f]{64}$/);
  expect(refilled).not.toBe(keyOf({ dependencies: view }));
});

// Kills: hashing the environment in insertion order instead of a canonical order.
test("environment order does not change the key", () => {
  expect(keyOf({ env: { LANG: "C", MODE: "ci" } })).toBe(deriveActionKey(base));
});

// Kills: hashing dependency members in mount order instead of as a set.
test("dependency member order does not change the key", () => {
  const reversed = { ...view, members: [...view.members].reverse() };
  expect(keyOf({ dependencies: reversed })).toBe(keyOf({ dependencies: view }));
});

// Kills: concatenating fields without length and count framing.
test.each<[string, Partial<ActionKeyInputs>, Partial<ActionKeyInputs>]>([
  ["argv boundary", { argv: ["ab", "c"] }, { argv: ["a", "bc"] }],
  ["argv into cwd", { argv: ["bun", "test"], cwd: "x" }, { argv: ["bun", "test", "x"], cwd: "" }],
  ["env name into value", { env: { AB: "c" } }, { env: { A: "Bc" } }],
  [
    "dependency member boundary",
    { dependencies: { ...view, members: ["ab", "c"] } },
    { dependencies: { ...view, members: ["a", "bc"] } },
  ],
  [
    "empty view against no view",
    { dependencies: { ...view, namespace: "", members: [] } },
    { dependencies: null },
  ],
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
  ["empty scope", { scope: "" }],
  ["malformed dependency cache key", { dependencies: { ...view, cacheKey: "E".repeat(64) } }],
  ["empty dependency manifest digest", { dependencies: { ...view, manifestSha256: "" } }],
  [
    "malformed dependency manifest digest",
    { dependencies: { ...view, manifestSha256: "C".repeat(64) } },
  ],
  ["non-finite limit", { limits: { ...base.limits, memGiB: Number.NaN } }],
])("%s gives no key", (_name, overrides) => {
  expect(keyOf(overrides)).toBeUndefined();
});

const file = {
  path: "src/a.ts",
  type: "file",
  size: 3,
  mtimeNs: 1_000_000n,
  mode: 0o644,
  sha256: "a".repeat(64),
} as const satisfies InspectedEntry;
const directory = { path: "src", type: "directory", mtimeNs: 1_000_000n, mode: 0o755 } as const;
const link = { path: "link", type: "symlink", mtimeNs: 1_000_000n, link: "src/a.ts" } as const;
const tree: readonly InspectedEntry[] = [directory, file, link];

// Kills: a changed domain tag, version, entry order or framing that does not bump the digest version.
test("the v2 input tree digest is pinned", async () => {
  expect(await deriveInputTreeDigest(tree, new WorkPacer(() => undefined))).toBe(
    "498582f84ca46af93bc9121319edd57617e59b706ea39a7f8e17471c7d55455c",
  );
});

// Kills: dropping any inspected property from the tree digest, so an edited workspace keeps its key.
test.each<[string, readonly InspectedEntry[]]>([
  ["file content", [directory, { ...file, sha256: "b".repeat(64) }, link]],
  ["file size", [directory, { ...file, size: 4 }, link]],
  ["file mode", [directory, { ...file, mode: 0o755 }, link]],
  ["file mtime", [directory, { ...file, mtimeNs: 2_000_000n }, link]],
  ["file path", [directory, { ...file, path: "src/b.ts" }, link]],
  ["symlink target", [directory, file, { ...link, link: "src" }]],
  ["missing entry", [directory, file]],
])("a different %s gives a different input tree digest", async (_name, changed) => {
  const digest = await deriveInputTreeDigest(changed, new WorkPacer(() => undefined));
  expect(digest).toMatch(/^[0-9a-f]{64}$/);
  expect(digest).not.toBe(await deriveInputTreeDigest(tree, new WorkPacer(() => undefined)));
});

// Kills: leaving the dependency mount point directories out of the tree digest.
test("dependency mount points change the input tree digest, in any order", async () => {
  const mounted = await deriveInputTreeDigest(tree, new WorkPacer(() => undefined), [
    "node_modules",
    "src/node_modules",
  ]);
  expect(mounted).toMatch(/^[0-9a-f]{64}$/);
  expect(mounted).not.toBe(await deriveInputTreeDigest(tree, new WorkPacer(() => undefined)));
  expect(mounted).not.toBe(
    await deriveInputTreeDigest(tree, new WorkPacer(() => undefined), ["node_modules"]),
  );
  expect(
    await deriveInputTreeDigest(tree, new WorkPacer(() => undefined), [
      "src/node_modules",
      "node_modules",
    ]),
  ).toBe(mounted);
});

// Kills: hashing entries in inspection order instead of a canonical order.
test("inspection order does not change the input tree digest", async () => {
  expect(await deriveInputTreeDigest([...tree].reverse(), new WorkPacer(() => undefined))).toBe(
    await deriveInputTreeDigest(tree, new WorkPacer(() => undefined)),
  );
});

// Kills: digesting a tree that holds entries the manifest cannot describe, instead of refusing.
test.each<[string, readonly InspectedEntry[]]>([
  ["special file", [...tree, { path: "fifo", type: "other" }]],
  ["setuid file", [directory, { ...file, mode: 0o4755 }]],
  ["duplicate path", [...tree, file]],
])("a tree with a %s gives no input tree digest", async (_name, inspected) => {
  expect(await deriveInputTreeDigest(inspected, new WorkPacer(() => undefined))).toBeUndefined();
});
