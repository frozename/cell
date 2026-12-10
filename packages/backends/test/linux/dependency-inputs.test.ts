import {
  DEFAULT_DEPENDENCY_INPUT_LIMITS,
  PrepareInputError,
  validateDependencyInputs,
} from "@cell/executor";
import { expect, test } from "bun:test";
import { mkdir, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";

import {
  dependencyHarness,
  digest,
  encoder,
  inputs,
  openLease,
  registry,
  signal,
} from "./dependency-fixtures.js";
import { cleanup, failure } from "./harness.js";

const root =
  '{"name":"root","workspaces":["packages/*"],"patchedDependencies":{"pkg@1.0.0":"patches/pkg.patch"}}';
const patch = "--- a/index.js\n+++ b/index.js\n";
const memberLock =
  '{"lockfileVersion":1,"workspaces":{"":{"name":"root"},"packages/a":{"name":"a"}},"packages":{}}';

// Kills: consuming workspace configuration or forgetting the bytes of declared member manifests and patch files.
test("only lockfile, manifests and patch bytes round trip through the inputs helper", async () => {
  const state = await dependencyHarness();
  try {
    const { dependencies, workspace } = await openLease(state);
    await mkdir(join(workspace, "packages/a"), { recursive: true });
    await mkdir(join(workspace, "patches"));
    for (const path of [".npmrc", ".npmrc.x", "bunfig.toml", "bun.lockb"]) {
      await symlink("missing", join(workspace, path));
    }
    await writeFile(join(workspace, "bun.lock"), memberLock);
    await writeFile(join(workspace, "package.json"), root);
    await writeFile(join(workspace, "packages/a/package.json"), '{"name":"a"}');
    await writeFile(join(workspace, "patches/pkg.patch"), patch);
    const result = await dependencies.readInputs(signal);
    expect(result).toEqual({
      lockfile: { name: "bun.lock", bytes: encoder.encode(memberLock) },
      rootManifest: encoder.encode(root),
      members: [{ path: "packages/a", manifest: encoder.encode('{"name":"a"}') }],
      patches: [{ path: "patches/pkg.patch", bytes: encoder.encode(patch) }],
    });
  } finally {
    await cleanup(state.root);
  }
});

// Kills: following lockfile or patch symlinks rather than giving a closed diagnostic.
test.each([
  ["bun.lock", "Lockfile is not a regular file"],
  ["patches/pkg.patch", "Patch file is not a regular file"],
] as const)("rejects a symlink input %s", async (path, message) => {
  const state = await dependencyHarness();
  try {
    const { dependencies, workspace } = await openLease(state);
    await mkdir(join(workspace, "patches"));
    await writeFile(join(workspace, "package.json"), root);
    await writeFile(join(workspace, "other"), "unrelated");
    await symlink(join(workspace, "other"), join(workspace, path));
    const rejected = await failure(dependencies.readInputs(signal));
    expect(rejected).toBeInstanceOf(PrepareInputError);
    expect(rejected).toMatchObject({ message });
  } finally {
    await cleanup(state.root);
  }
});

// Kills: following symlinked members and treating them as root-declared packages.
test("a symlinked member does not satisfy the lockfile's member set", async () => {
  const state = await dependencyHarness();
  try {
    const { dependencies, workspace } = await openLease(state);
    await mkdir(join(workspace, "packages"));
    await mkdir(join(workspace, "fixture"));
    await writeFile(join(workspace, "fixture/package.json"), '{"name":"a"}');
    await symlink("../fixture", join(workspace, "packages/a"));
    await writeFile(join(workspace, "bun.lock"), memberLock);
    await writeFile(join(workspace, "package.json"), '{"name":"root","workspaces":["packages/*"]}');
    const result = await dependencies.readInputs(signal);
    expect(result.members).toEqual([]);
    expect(() =>
      validateDependencyInputs(result, digest(encoder.encode(memberLock)), [registry.default]),
    ).toThrow("workspace");
  } finally {
    await cleanup(state.root);
  }
});

// Kills: silently truncating oversized raw inputs to the accepted limit.
test("oversized lockfile preserves the overflow byte for executor validation", async () => {
  const state = await dependencyHarness();
  try {
    const { dependencies, workspace } = await openLease(state);
    const size = DEFAULT_DEPENDENCY_INPUT_LIMITS.lockfileBytes + 1;
    await writeFile(join(workspace, "bun.lock"), new Uint8Array(size));
    const result = await dependencies.readInputs(signal);
    expect(result.lockfile?.bytes.byteLength).toBe(size);
    expect(() =>
      validateDependencyInputs(result, digest(inputs.lockfile.bytes), [registry.default]),
    ).toThrow("Lockfile exceeds size limit");
  } finally {
    await cleanup(state.root);
  }
});

// Kills: opening a path outside the dependency input vocabulary or accepting malformed framing.
test("skips unsafe patch paths and rejects a truncated frame as unavailable", async () => {
  const state = await dependencyHarness();
  const malformed = await dependencyHarness({ malformedDependencyFrame: true });
  try {
    const { dependencies, workspace } = await openLease(state);
    await writeFile(join(workspace, ".npmrc"), "ignored");
    await writeFile(
      join(workspace, "package.json"),
      '{"name":"root","patchedDependencies":{"pkg@1.0.0":"../.npmrc"}}',
    );
    expect((await dependencies.readInputs(signal)).patches).toEqual([]);
    const corrupt = await openLease(malformed);
    const failure: unknown = await corrupt.dependencies
      .readInputs(signal)
      .catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(Error);
    expect(failure).not.toBeInstanceOf(PrepareInputError);
    expect(failure).toMatchObject({ message: "Malformed dependency input frame" });
  } finally {
    await cleanup(state.root);
    await cleanup(malformed.root);
  }
});
