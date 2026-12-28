import type { DependencyInputs } from "@cell/executor";

import { KeyedMap } from "@cell/contract/untrusted";
import { PrepareInputError, runPrepare, validateDependencyInputs, WorkPacer } from "@cell/executor";
import { expect, test } from "bun:test";
import { Hash } from "node:crypto";

import { computePatchSetDigest, deriveCacheKey } from "#prepare-cache-key";

import { largestStep, turnsDuring } from "../workspace/turns.js";
import { bytes, digest, integrity } from "./fixture.js";
import { scenario } from "./run-fakes.js";

const mib = 1024 * 1024;
const longRange = `${"1||".repeat(1365)}1`;
const manyComparators = "1 ".repeat(2048);

interface Inputs extends DependencyInputs {
  readonly lockfile: NonNullable<DependencyInputs["lockfile"]>;
}

function repeated(size: number, item: (index: number) => string): string {
  const items: string[] = [];
  for (let length = 0; length < size; length += items.at(-1)?.length ?? size)
    items.push(item(items.length));
  return items.join(",\n");
}

function lockText(packages: string, workspaces = '"":{"name":"root"}', fields = ""): string {
  return `{"lockfileVersion":1,"workspaces":{${workspaces}},"packages":{${packages}}${fields}}`;
}

function withLock(text: string, rest: Partial<Omit<DependencyInputs, "lockfile">> = {}): Inputs {
  return {
    rootManifest: bytes('{"name":"root"}'),
    members: [],
    patches: [],
    ...rest,
    lockfile: { name: "bun.lock", bytes: bytes(text) },
  };
}

const integerLike = (at: number): string => String(3_000_000_000 + at);

/** The entries of an object with `count` integer-like names, which the engine sorts to list them. */
function integers(count: number, value = '"^1"'): string {
  return Array.from({ length: count }, (_, at) => `"${integerLike(at)}":${value}`).join(",");
}

const tuple = (name: string, metadata = "{}"): string =>
  `["${name}@1.2.3", "", ${metadata}, "${integrity}"]`;

function longManifests(): Inputs {
  const manifests = Array.from({ length: 6 }, (_, index) => {
    const ranges = repeated(mib - 16_384, (at) => `"gear-${String(at)}": "${longRange}"`);
    return `{"name":"m${String(index)}","dependencies":{${ranges}}}`;
  });
  const members = manifests.map((text, index) => ({
    path: `packages/m${String(index)}`,
    manifest: bytes(text),
  }));
  const workspaces = manifests.map((text, index) => `"packages/m${String(index)}":${text}`);
  return withLock(lockText("", ['"":{"name":"root"}', ...workspaces].join(",")), {
    rootManifest: bytes('{"name":"root","workspaces":["packages/*"]}'),
    members,
  });
}

/** Members whose manifests hold no values, so that only their bytes cost anything. */
function sparseManifests(manifest: string): Inputs {
  const paths = Array.from({ length: 60 }, (_, index) => `packages/m${String(index)}`);
  const workspaces = ['"":{"name":"root"}', ...paths.map((path) => `"${path}":{}`)].join(",");
  return withLock(lockText("", workspaces), {
    rootManifest: bytes('{"name":"root","workspaces":["packages/*"]}'),
    members: paths.map((path) => ({ path, manifest: bytes(manifest) })),
  });
}

function inputBytes({ lockfile, rootManifest, members, patches }: Inputs): number {
  const texts = [lockfile.bytes, rootManifest, ...members.map(({ manifest }) => manifest)];
  return [...texts, ...patches.map((patch) => patch.bytes)].reduce(
    (total, text) => total + (text?.byteLength ?? 0),
    0,
  );
}

function patched(count: number, text: string): Inputs {
  const names = Array.from({ length: count }, (_, index) => `gear-${String(index)}`);
  const map = names.map((name) => `"${name}@1.2.3":"patches/${name}.patch"`).join(",");
  const packages = names.map((name) => `"${name}":${tuple(name)}`).join(",");
  return withLock(lockText(packages, undefined, `,"patchedDependencies":{${map}}`), {
    rootManifest: bytes(`{"name":"root","patchedDependencies":{${map}}}`),
    patches: names.map((name) => ({ path: `patches/${name}.patch`, bytes: bytes(text) })),
  });
}

const header = "--- a/file\n+++ b/file\n";
const deepPath = `${"a/".repeat(2040)}file`;
const padding = " ".repeat(mib - 2);
const works: readonly [string, () => Inputs][] = [
  [
    "a lockfile of long ranges",
    (): Inputs =>
      withLock(
        lockText(
          repeated(31 * mib, (at) => {
            const name = `gear-${String(at)}`;
            const range = at % 2 === 0 ? longRange : manyComparators;
            return `"${name}": ${tuple(name, `{ "dependencies": { "part": "${range}" } }`)}`;
          }),
        ),
      ),
  ],
  [
    "a lockfile of long package keys",
    (): Inputs =>
      withLock(
        lockText(
          repeated(8 * mib, (at) => `"${"a/".repeat(2000)}p${String(at)}/gear": ${tuple("gear")}`),
        ),
      ),
  ],
  [
    "a lockfile with as many values as are allowed",
    (): Inputs => {
      const entries = Array.from({ length: 499_000 }, (_, at) => `"part-${String(at)}":"^1"`);
      const metadata = `{"dependencies":{${entries.join(",")}}}`;
      return withLock(lockText(`"gear": ${tuple("gear", metadata)}`));
    },
  ],
  [
    "a lockfile with as many integer-like names as are allowed",
    (): Inputs => {
      const metadata = `{"dependencies":{${integers(499_000)}}}`;
      return withLock(lockText(`"gear": ${tuple("gear", metadata)}`));
    },
  ],
  [
    "a lockfile of long strings and whitespace",
    (): Inputs => {
      const item = `${" ".repeat(32_768)}"${String.raw`A`.repeat(5400)}",`;
      const names = item.repeat(480);
      return withLock(lockText("", undefined, `,"trustedDependencies":[${names}]`));
    },
  ],
  ["manifests of long ranges", longManifests],
  ["manifests padded at the start", (): Inputs => sparseManifests(`${padding}{}`)],
  ["manifests padded at the end", (): Inputs => sparseManifests(`{}${padding}`)],
  ["manifests of one padded empty object", (): Inputs => sparseManifests(`{${padding}}`)],
  ["patches of empty lines", (): Inputs => patched(8, header + "\n".repeat(mib - header.length))],
  [
    "patches of one long hunk",
    (): Inputs => patched(8, `${header}@@ -0,0 +1,500000 @@\n${"+\n".repeat(500_000)}`),
  ],
  [
    "patches of deep targets",
    (): Inputs => patched(8, `--- a/${deepPath}\n+++ b/${deepPath}\n`.repeat(127)),
  ],
  [
    "patches with a deep target only on the second line of each header",
    (): Inputs => patched(8, `--- a/file\n+++ b/${deepPath}\n`.repeat(255)),
  ],
  [
    "patches with a deep target only on the first line of each header",
    (): Inputs => patched(8, `--- a/${deepPath}\n+++ b/file\n`.repeat(255)),
  ],
  ["as many patches as are allowed", (): Inputs => patched(1024, header)],
];

async function check(
  inputs: Inputs,
  lockDigest: string,
  ended: () => void = () => undefined,
): Promise<unknown> {
  const pacer = new WorkPacer(ended, 0);
  const validated = await validateDependencyInputs(inputs, lockDigest, [], pacer);
  const patchSetDigest = await computePatchSetDigest(validated.patches, pacer);
  const { platform, registryIdentity } = scenario().preparer;
  return await deriveCacheKey(
    {
      ...platform,
      lockfileBytes: validated.lockfile.bytes,
      bun: "1.4.3",
      kind: "check",
      registryIdentity,
      patchSetDigest,
    },
    pacer,
  );
}

const size = (value: unknown): number =>
  typeof value === "string" || value instanceof Uint8Array ? value.length : 1;
const selfSize = (self: unknown): number => size(String(self));
/** An entry of a key listing counts as the text it takes as long to read as to sort one key. */
const listSize = (_self: unknown, _args: unknown[], result: unknown): number =>
  Array.isArray(result) ? result.length * 256 : 0;
const resultSize = (_self: unknown, _args: unknown[], result: unknown): number => size(result);
const firstSize = (_self: unknown, [value]: unknown[]): number => size(value);

/**
 * The characters and bytes handed to the calls that read text, and the small calls beside them.
 * `exec` is left out: the engine reads a text once per match when it is replaced.
 */
const reading = [
  [String.prototype, "split", selfSize],
  [String.prototype, "match", selfSize],
  [String.prototype, "toLowerCase", selfSize],
  [String.prototype, "replaceAll", selfSize],
  [RegExp.prototype, "test", firstSize],
  [Buffer.prototype, "toString", resultSize],
  [Hash.prototype, "update", firstSize],
  [Object, "keys", listSize],
  [Object, "values", listSize],
  [Object, "entries", listSize],
  [KeyedMap.prototype, "has"],
  [String.prototype, "startsWith"],
] as const;

// Kills: parsing, validating or hashing any part of the largest inputs without a yield, or
// charging a long text or many short ones less than reading them costs, or listing the names of a
// large map in one step, or not charging the text around a manifest's values or the second line of a patch header.
test.each(works)(
  "checking %s yields at a bounded interval",
  async (_label, prepare) => {
    const inputs = prepare();
    const lockDigest = digest(inputs.lockfile.bytes);
    const { outcome, turns } = await turnsDuring(() => check(inputs, lockDigest));
    expect(outcome).toMatch(/^[\da-f]{64}$/u);
    expect(turns).toBeGreaterThan(8);
    // The parser reads single bytes, which the calls counted below do not show.
    expect(turns).toBeGreaterThan(inputBytes(inputs) / (2 * mib));
    // Reading any of these inputs whole takes at least twice this.
    const step = await largestStep(() => check(inputs, lockDigest), reading);
    expect(step).toBeLessThan(3 * mib);
  },
  60_000,
);

interface Listed {
  readonly manifest?: string;
  readonly workspaces?: string;
  readonly packages?: string;
  readonly lock?: string;
}

function listed({
  manifest = "",
  workspaces = '"":{"name":"root"}',
  packages,
  lock,
}: Listed): Inputs {
  return withLock(lockText(packages ?? "", workspaces, lock), {
    rootManifest: bytes(`{"name":"root"${manifest}}`),
  });
}

const many = 50_000;
const shared = (fields: string): Listed => ({
  manifest: fields,
  workspaces: `"":{"name":"root"${fields}}`,
});
const listings: readonly [string, string, () => Listed][] = [
  ["dependencies", "accepted", (): Listed => shared(`,"dependencies":{${integers(many)}}`)],
  [
    "peers beside an optional one",
    "accepted",
    (): Listed => ({
      manifest: `,"peerDependencies":{${integers(many)}},"peerDependenciesMeta":{"part":{"optional":true}}`,
      workspaces: `"":{"name":"root","peerDependencies":{${integers(many)},"part":"*"},"optionalPeers":["part"]}`,
    }),
  ],
  [
    "peer settings",
    "accepted",
    (): Listed => ({ manifest: `,"peerDependenciesMeta":{${integers(many, "{}")}}` }),
  ],
  [
    "catalog entries",
    "accepted",
    (): Listed => {
      const catalog = `,"catalog":{${integers(many)}}`;
      return { manifest: catalog, lock: catalog };
    },
  ],
  [
    "catalogs",
    "accepted",
    (): Listed => {
      const catalogs = `,"catalogs":{${integers(many, "{}")}}`;
      return { manifest: catalogs, lock: catalogs };
    },
  ],
  [
    "packages and overrides",
    "accepted",
    (): Listed => {
      const overrides = `,"overrides":{${integers(many)}}`;
      const packages = Array.from({ length: many }, (_, at) => {
        const name = integerLike(at);
        return `"${name}":${tuple(name)}`;
      });
      return { manifest: overrides, lock: overrides, packages: packages.join(",") };
    },
  ],
  [
    "workspace paths",
    "Lockfile workspace members do not match",
    (): Listed => ({ workspaces: integers(many, "{}") }),
  ],
  [
    "workspace fields",
    "Disallowed lockfile workspace key",
    (): Listed => ({ workspaces: `"":{"name":"root",${integers(many)}}` }),
  ],
  [
    "lockfile fields",
    "Unsupported Bun lockfile key",
    (): Listed => ({ lock: `,${integers(many)}` }),
  ],
  [
    "lockfile patches",
    "Too many patched dependencies",
    (): Listed => ({ lock: `,"patchedDependencies":{${integers(many)}}` }),
  ],
  [
    "manifest patches",
    "Too many patched dependencies",
    (): Listed => ({ manifest: `,"patchedDependencies":{${integers(many)}}` }),
  ],
  [
    "workspace settings",
    "Invalid workspaces declaration",
    (): Listed => ({ manifest: `,"workspaces":{"packages":[],${integers(many)}}` }),
  ],
];

// Kills: listing the names, values or entries of any one map of a manifest or lockfile in one step.
test.each(listings)(
  "integer-like names of %s are not listed in one step",
  async (_label, expected, parts) => {
    const inputs = listed(parts());
    const lockDigest = digest(inputs.lockfile.bytes);
    let outcome: unknown;
    const step = await largestStep(async () => {
      outcome = await check(inputs, lockDigest).then(
        () => "accepted",
        (error: unknown) => (error instanceof PrepareInputError ? error.message : error),
      );
    }, reading);
    expect(outcome).toBe(expected);
    expect(step).toBeLessThan(3 * mib);
  },
  60_000,
);

// Kills: charging a value only for its text, so that short ones, which cost their own reading and
// storing, are read by the hundred thousand between two yields.
test("a lockfile of the shortest values yields at a bounded number of them", async () => {
  const values = new Array<string>(499_000).fill("1").join(",");
  const inputs = withLock(lockText("", undefined, `,"trustedDependencies":[${values}]`));
  const lockDigest = digest(inputs.lockfile.bytes);
  // The parser takes the text of each value once.
  const step = await largestStep(() => check(inputs, lockDigest), [[Buffer.prototype, "toString"]]);
  expect(step).toBeGreaterThan(0);
  expect(step).toBeLessThan(10_000);
});

// Kills: comparing all entries of a large manifest and its lockfile entry without a yield.
test("comparing equal maps of a manifest and the lockfile yields at a bounded interval", async () => {
  const names = Array.from({ length: many }, (_, at) => `"part-${String(at)}":"^1"`).join(",");
  const inputs = listed(shared(`,"dependencies":{${names}}`));
  const lockDigest = digest(inputs.lockfile.bytes);
  // Only the comparison reads the value of each entry by its name.
  const step = await largestStep(() => check(inputs, lockDigest), [[KeyedMap.prototype, "get"]]);
  expect(step).toBeGreaterThan(0);
  expect(step).toBeLessThan(many / 5);
});

// Kills: checking integer-like workspace paths or patch keys in another order than ascending, which
// would change the reason reported for an input with more than one.
test("integer-like workspace paths and patch keys are checked in ascending order", async () => {
  const members = ["20", "3"].map((path) => ({ path, manifest: bytes("{}") }));
  const workspaces = '"":{"name":"root"},"20":{"dependencies":1},"3":{"other":1}';
  const paths = withLock(lockText("", workspaces), {
    rootManifest: bytes('{"name":"root","workspaces":["*"]}'),
    members,
  });
  const patches = listed({
    packages: `"gear":${tuple("gear")}`,
    lock: ',"patchedDependencies":{"gear@1.2.3":"gear","3":"3.patch"}',
  });
  const reason = (inputs: Inputs): Promise<unknown> =>
    check(inputs, digest(inputs.lockfile.bytes)).catch((error: unknown) => error);
  expect(await reason(paths)).toEqual(new PrepareInputError("Disallowed lockfile workspace key"));
  expect(await reason(patches)).toEqual(
    new PrepareInputError("Patch key does not name a registry package"),
  );
});

// Kills: going on after the check a yield ends with has thrown, or reporting what it threw as
// invalid input.
test.each(works)(
  "checking %s ends at the yield whose check throws",
  async (_label, prepare) => {
    const inputs = prepare();
    const lockDigest = digest(inputs.lockfile.bytes);
    const { turns } = await turnsDuring(() => check(inputs, lockDigest));
    for (const last of [1, Math.ceil(turns / 2)]) {
      const ended = new Error("ended");
      let checks = 0;
      const { outcome } = await turnsDuring(() =>
        check(inputs, lockDigest, () => {
          checks += 1;
          if (checks === last) throw ended;
        }),
      );
      expect(outcome).toBe(ended);
      expect(checks).toBe(last);
    }
  },
  60_000,
);

// Kills: a prepare that checks its inputs without a yield or goes on once its lease has ended.
test("a prepare yields while it checks its inputs and ends there with its lease", async () => {
  const { calls, ctx, lease, preparer } = scenario();
  const inputs = patched(1024, header);
  preparer.dependencyInputs = inputs;
  const error = { code: "lease_invalid", sshExit: 65, message: "Invalid lease" } as const;
  const { outcome, turns } = await turnsDuring(
    () => runPrepare({ ...ctx, lockfileDigest: digest(inputs.lockfile.bytes) }),
    (turn) => {
      if (turn === 4) lease.error = error;
    },
  );
  expect(outcome).toEqual({ ok: false, error });
  expect(turns).toBeLessThan(8);
  expect(calls).toEqual(["readInputs"]);
  expect(ctx.slots.state).toEqual({ held: 0, clients: 0, waiting: 0 });
});
