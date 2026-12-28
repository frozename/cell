import {
  DEFAULT_DEPENDENCY_INPUT_LIMITS,
  PrepareInputError,
  validateDependencyInputs,
  WorkPacer,
} from "@cell/executor";
import { expect, test } from "bun:test";
import { mkdir, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { collectDependencyInputs, decodeDependencyInputs } from "#linux-dependency-inputs";

import {
  dependencyHarness,
  digest,
  encoder,
  inputs,
  openLease,
  registry,
  signal,
} from "./dependency-fixtures.js";
import { withScratch } from "./git-fixture.js";
import { cleanup, failure } from "./harness.js";
import { portableWorkspaceFilesystem } from "./workspace-helper-fixture.js";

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
    expect(
      await failure(
        validateDependencyInputs(
          result,
          digest(encoder.encode(memberLock)),
          [registry.default],
          new WorkPacer(() => undefined),
        ),
      ),
    ).toMatchObject({ message: expect.stringContaining("workspace") as unknown });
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
    expect(
      await failure(
        validateDependencyInputs(
          result,
          digest(inputs.lockfile.bytes),
          [registry.default],
          new WorkPacer(() => undefined),
        ),
      ),
    ).toMatchObject({ message: "Lockfile exceeds size limit" });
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

async function inputPaths(manifest: string | Uint8Array): Promise<string[]> {
  return await withScratch("cell-inputs-", async (scratch) => {
    const workspace = join(scratch, "workspace");
    for (const name of ["a", "b", "c"]) {
      await mkdir(join(workspace, "packages", name), { recursive: true });
      await writeFile(join(workspace, "packages", name, "package.json"), "{}");
      await writeFile(join(workspace, `${name}.patch`), name);
    }
    await writeFile(join(workspace, "package.json"), manifest);
    const frames = await collectDependencyInputs(portableWorkspaceFilesystem(), workspace);
    const { members, patches } = await decodeDependencyInputs(frames, () => undefined);
    return [...members, ...patches].map(({ path }) => path);
  });
}

const deep = (depth: number): string => "[".repeat(depth) + "]".repeat(depth);

// Kills: a manifest read in another way than JSON.parse reads it: one that repeats a name, has
// names of its own or lists a patch twice loses its inputs, or keeps those of the first value.
test("the inputs of a manifest are those of its last values", async () => {
  const workspaces = '"workspaces":{"packages":["packages/b"],"catalog":{"x":"1"}}';
  const patches =
    '{"x@1":"c.patch","y@1":"b.patch","x@1":"a.patch","z@1":"b.patch","w@1":1,"v":"v"}';
  const text = `{"sample":1,"workspaces":["packages/a"],${workspaces},"patched\\u0044ependencies":${patches}}`;
  expect(await inputPaths(text)).toEqual(["packages/b", "a.patch", "b.patch"]);
  const list = '{"workspaces":["packages/*"],"patchedDependencies":["a.patch"]}';
  expect((await inputPaths(list)).sort()).toEqual(["packages/a", "packages/b", "packages/c"]);
  for (const other of [`${text},`, `\uFEFF${text}`, `${text},${text}`, `[${text}]`, "1", ""])
    expect(await inputPaths(other)).toEqual([]);
  const bytes = Buffer.concat([
    Buffer.from('{"a":"'),
    Buffer.of(0xff),
    Buffer.from(`",${text.slice(1)}`),
  ]);
  expect(await inputPaths(bytes)).toEqual([]);
});

// Kills: reading a manifest nested deeper than the node accepts, or refusing one that is not.
test("a manifest is read to the depth the node accepts", async () => {
  const nested = (depth: number): string => `{"a":${deep(depth - 1)},"workspaces":["packages/a"]}`;
  expect(await inputPaths(nested(64))).toEqual(["packages/a"]);
  expect(await inputPaths(nested(65))).toEqual([]);
});

function patchFrame(path: string): Buffer {
  const header = Buffer.alloc(9 + path.length);
  header.writeUInt8(5);
  header.writeUInt32BE(path.length, 1);
  header.write(path, 5);
  return header;
}

// Kills: decoding every frame in one step, or going on after the check at a yield has thrown.
test("decoding many framed files yields and ends at the yield whose check throws", async () => {
  const count = 20_000;
  const paths = Array.from({ length: count }, (_, index) => `${String(index)}.patch`);
  const output = Buffer.concat(paths.map(patchFrame));
  let yields = 0;
  const decoded = await decodeDependencyInputs(output, () => {
    yields += 1;
  });
  expect(decoded.patches.map(({ path }) => path)).toEqual(paths);
  expect(yields).toBeGreaterThan(64);
  const ended = new Error("ended");
  let checks = 0;
  const stopped = await failure(
    decodeDependencyInputs(output, () => {
      checks += 1;
      if (checks === 2) throw ended;
    }),
  );
  expect(stopped).toBe(ended);
  expect(checks).toBe(2);
});
