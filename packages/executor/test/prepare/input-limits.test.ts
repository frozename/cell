import { type DependencyInputs, PrepareInputError } from "@cell/executor";
import { expect, spyOn, test } from "bun:test";

import { bytes, digest, integrity, origin } from "./fixture.js";
import { settled, validateDependencyInputs } from "./paced.js";
import { gitPatch } from "./patch-fixture.js";

const limit = 4096;
const lengthError = "Dependency name or version exceeds length limit";

interface Parts {
  readonly metadata?: Record<string, unknown>;
  /** Fields that the root manifest and its lockfile entry share. */
  readonly root?: Record<string, unknown>;
  readonly manifest?: Record<string, unknown>;
  readonly locked?: Record<string, unknown>;
  readonly packages?: Record<string, unknown>;
  readonly lock?: Record<string, unknown>;
  readonly patches?: DependencyInputs["patches"];
}

const gear = (metadata: unknown = {}): unknown[] => ["gear@1.2.3", "", metadata, integrity];

function check(parts: Parts): Promise<unknown> {
  const lock = bytes(
    JSON.stringify({
      lockfileVersion: 1,
      workspaces: { "": { name: "root", ...parts.root, ...parts.locked } },
      packages: { gear: gear(parts.metadata), ...parts.packages },
      ...parts.lock,
    }),
  );
  return validateDependencyInputs(
    {
      lockfile: { name: "bun.lock", bytes: lock },
      rootManifest: bytes(JSON.stringify({ name: "root", ...parts.root, ...parts.manifest })),
      members: [],
      patches: parts.patches ?? [],
    },
    digest(lock),
    [origin],
  );
}

/** `text` followed by as many of `fill` as reach `length`. */
const padded = (length: number, text: string, fill: string): string => text.padEnd(length, fill);

const named: readonly [string, (length: number) => Parts][] = [
  ["a package's range", (n): Parts => ({ metadata: { dependencies: { a: padded(n, "1", " ") } } })],
  [
    "a package's dependency name",
    (n): Parts => ({ metadata: { dependencies: { [padded(n, "a", "b")]: "1" } } }),
  ],
  [
    "an optional peer",
    (n): Parts => ({
      metadata: {
        peerDependencies: { [padded(n, "a", "b")]: "npm:gear@1" },
        optionalPeers: [padded(n, "a", "b")],
      },
    }),
  ],
  [
    "a scoped optional peer that no other field names",
    (n): Parts => ({ metadata: { optionalPeers: [padded(n, "@a/", "b")] } }),
  ],
  ["a manifest's range", (n): Parts => ({ root: { dependencies: { a: padded(n, "1", " ") } } })],
  [
    "a manifest's dependency name",
    (n): Parts => ({ root: { devDependencies: { [padded(n, "a", "b")]: "1" } } }),
  ],
  [
    "a manifest's optional peer",
    (n): Parts => {
      const name = padded(n, "a", "b");
      return {
        manifest: { peerDependenciesMeta: { [name]: { optional: true } } },
        locked: { peerDependencies: { [name]: "*" }, optionalPeers: [name] },
      };
    },
  ],
  ["a package key", (n): Parts => ({ packages: { [`${padded(n - 5, "a", "b")}/gear`]: gear() } })],
  [
    "a package's name and version",
    (n): Parts => {
      const resolution = padded(n, "part@1.2.3-", "a");
      return { packages: { part: [resolution, "", {}, integrity] } };
    },
  ],
  [
    "an override",
    (n): Parts => {
      const overrides = { gear: padded(n, "1", " ") };
      return { manifest: { overrides }, lock: { overrides } };
    },
  ],
  [
    "a catalog entry",
    (n): Parts => {
      const catalogs = { tools: { gear: padded(n, "1", " ") } };
      return { manifest: { catalogs }, lock: { catalogs } };
    },
  ],
];

// Kills: leaving one kind of name, range or key out of the length limit, moving it by one, or
// splitting a text that is over it.
test.each(named)("%s may have 4,096 characters and is split only up to that", async (_, parts) => {
  expect(await settled(() => check(parts(limit)))).not.toThrow();
  const split = spyOn(String.prototype, "split");
  try {
    const refused = await settled(() => check(parts(limit + 1)));
    expect(refused).toThrow(PrepareInputError);
    expect(refused).toThrow(lengthError);
    expect(Math.max(0, ...split.mock.contexts.map((text) => String(text).length))).toBeLessThan(
      limit + 1,
    );
  } finally {
    split.mockRestore();
  }
});

const patchKey = "gear@1.2.3";

function patched(path: string, text = gitPatch): Parts {
  const patchedDependencies = { [patchKey]: path };
  return {
    manifest: { patchedDependencies },
    lock: { patchedDependencies },
    patches: [{ path, bytes: bytes(text) }],
  };
}

// Kills: splitting a patch path or target longer than any path that can be opened.
test("patch paths and targets may have 4,096 characters", async () => {
  const path = (length: number): string => `${"p".repeat(length - 6)}.patch`;
  expect(await settled(() => check(patched(path(limit))))).not.toThrow();
  expect(await settled(() => check(patched(path(limit + 1))))).toThrow("Invalid patch path");
  const target = (length: number): string =>
    `--- /dev/null\n+++ b/${"t".repeat(length)}\n@@ -0,0 +1 @@\n+x\n`;
  expect(await settled(() => check(patched("p.patch", target(limit))))).not.toThrow();
  expect(await settled(() => check(patched("p.patch", target(limit + 1))))).toThrow(
    "Invalid patch header or target",
  );
});

const run = 64 * 1024;
const runError = "Dependency input text exceeds length limit";

function lockWith(value: string): Uint8Array {
  return bytes(
    `{"lockfileVersion":1,"workspaces":{"":{"name":"root"}},"packages":{},"trustedDependencies":[${value}]}`,
  );
}

// Kills: reading a string, number or run of whitespace of the lockfile of any length in one step,
// moving the limit by one, or applying it to a manifest.
test.each([
  ["string", (n: number): string => `"${"a".repeat(n - 2)}"`],
  ["number", (n: number): string => "1".repeat(n)],
  ["fraction", (n: number): string => `1.${"0".repeat(n - 2)}`],
  ["run of whitespace", (n: number): string => `${" ".repeat(n)}1`],
])("a %s of the lockfile may have 64 KiB", async (_label, value) => {
  const validate = (lock: Uint8Array, manifest = '{"name":"root"}'): Promise<unknown> =>
    validateDependencyInputs(
      {
        lockfile: { name: "bun.lock", bytes: lock },
        rootManifest: bytes(manifest),
        members: [],
        patches: [],
      },
      digest(lock),
      [origin],
    );
  expect(await settled(() => validate(lockWith(value(run))))).not.toThrow();
  expect(await settled(() => validate(lockWith(value(run + 1))))).toThrow(runError);
  const manifest = `{"name":"root","description":${value(run + 1)}}`;
  expect(await settled(() => validate(lockWith("1"), manifest))).not.toThrow();
});
