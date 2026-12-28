import { expect, test } from "bun:test";

import { bytes, digest, integrity, origin } from "./fixture.js";
import {
  parseBunLock,
  settled,
  validateDependencyInputs,
  validateLockfilePolicy,
} from "./paced.js";

const root = { name: "root", workspaces: { packages: ["packages/app"] } };
const app = { name: "app" };
const path = "packages/app";
const maps = ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"];
const policyFields = ["overrides", "resolutions", "catalog", "catalogs"];
const tuple = (name: string, version = "1.2.3", metadata: unknown = {}): readonly unknown[] => [
  `${name}@${version}`,
  "",
  metadata,
  integrity,
];
const encode = (value: unknown): Uint8Array => bytes(JSON.stringify(value));

interface Case {
  readonly manifest?: unknown;
  readonly member?: unknown;
  readonly workspaces?: Record<string, unknown>;
  readonly packages?: Record<string, unknown>;
  readonly policy?: Record<string, unknown>;
}

function check({
  manifest = root,
  member = app,
  workspaces = { "": { name: root.name }, [path]: app },
  packages = { app: [`app@workspace:${path}`] },
  policy = {},
}: Case = {}): Promise<unknown> {
  const lock = encode({ lockfileVersion: 2, workspaces, packages, ...policy });
  return validateDependencyInputs(
    {
      lockfile: { name: "bun.lock", bytes: lock },
      rootManifest: manifest instanceof Uint8Array ? manifest : encode(manifest),
      members: [{ path, manifest: member instanceof Uint8Array ? member : encode(member) }],
      patches: [],
    },
    digest(lock),
    [origin],
  );
}

async function checkPolicy({ workspaces = {}, packages = {}, policy = {} }: Case): Promise<void> {
  const lock = await parseBunLock(encode({ lockfileVersion: 2, workspaces, packages, ...policy }));
  await validateLockfilePolicy(lock, [], [origin]);
}

// Kills: comparing only one workspace, ignoring a dependency map, or comparing only its size or keys.
test.each(maps)("requires exact root and member %s maps", async (map) => {
  const original = { gear: "1.2.3", tool: "^2" };
  for (const drift of [{ gear: "1.2.4", tool: "^2" }, { gear: "1.2.3", part: "^2" }, {}]) {
    expect(
      await settled(() =>
        check({
          manifest: { ...root, [map]: original },
          workspaces: { "": { name: root.name, [map]: drift }, [path]: app },
        }),
      ),
    ).toThrow("Manifest and lockfile workspace do not match");
    expect(
      await settled(() =>
        check({
          member: { ...app, [map]: drift },
          workspaces: { "": { name: root.name }, [path]: { ...app, [map]: original } },
        }),
      ),
    ).toThrow("Manifest and lockfile workspace do not match");
  }
});

// Kills: merging dependency maps before comparison or comparing their keys in insertion order.
test("compares map sections separately and ignores key insertion order", async () => {
  const dependencies = { tool: "1.2.3", gear: "^2" };
  expect(
    await settled(() =>
      check({
        manifest: { ...root, dependencies },
        workspaces: { "": { name: root.name, devDependencies: dependencies }, [path]: app },
      }),
    ),
  ).toThrow("Manifest and lockfile workspace do not match");
  expect(
    await settled(() =>
      check({
        manifest: { ...root, dependencies, devDependencies: {} },
        workspaces: {
          "": { name: root.name, dependencies: { gear: "^2", tool: "1.2.3" } },
          [path]: app,
        },
      }),
    ),
  ).not.toThrow();
});

// Kills: accepting missing or mismatched workspace names or treating a missing root entry as a match.
test("checks root and member workspace identity separately from dependency contents", async () => {
  for (const workspaces of [
    { "": { name: "other" }, [path]: app },
    { "": { name: root.name }, [path]: { name: "App" } },
    { "": {}, [path]: app },
    { "": { name: root.name }, [path]: {} },
    { [path]: app },
  ]) {
    expect(await settled(() => check({ workspaces }))).toThrow(
      "Manifest and lockfile workspace do not match",
    );
  }
  expect(
    await settled(() =>
      check({ manifest: { workspaces: root.workspaces }, workspaces: { "": {}, [path]: app } }),
    ),
  ).not.toThrow();
});

const badSpecs = [
  "git+https://example.org/gear.git",
  "git",
  "file:gear",
  "file",
  "link:gear",
  "link",
  "https://example.org/gear.tgz",
  "http",
  "npm:other@1",
  "example/gear",
  "latest",
  "1.2.3+build",
  "1.2.3.4",
  "01.2.3",
  "1.2.3-01",
  "1.2.3-alpha..1",
  "1.2.3 ||",
  "1.2.3\n",
  "workspace:^1.2.3",
  "workspace:1.2",
  "workspace:",
  "catalog:other:extra",
  "catalog:other/extra",
  "",
  1,
];

// Kills: accepting a non-SemVer dependency source or validating only mismatched manifests.
test.each(badSpecs)("rejects dependency spec %p even when both sources agree", async (spec) => {
  const dependencies = { gear: spec };
  expect(
    await settled(() =>
      check({
        manifest: { ...root, dependencies },
        workspaces: { "": { name: root.name, dependencies }, [path]: app },
      }),
    ),
  ).toThrow("Disallowed workspace dependencies");
});

// Kills: skipping manifest-side or lockfile-side map validation, or accepting a malformed map.
test.each([null, [], "1.2.3", { gear: "latest" }].map((map) => ({ map })))(
  "rejects invalid maps independently in each input",
  async ({ map }) => {
    expect(await settled(() => check({ member: { ...app, dependencies: map } }))).toThrow(
      "Disallowed workspace dependencies",
    );
    expect(await settled(() => checkPolicy({ workspaces: { "": { dependencies: map } } }))).toThrow(
      "Disallowed workspace dependencies",
    );
  },
);

// Kills: validating tuple shape without validating dependency maps in registry tuple metadata.
test.each(maps)("checks tuple metadata %s specs, map shape and case collisions", async (map) => {
  for (const value of [{ gear: "file:gear" }, [], { gear: "1.2.3", Gear: "2.0.0" }]) {
    expect(
      await settled(() =>
        checkPolicy({ packages: { tool: tuple("tool", "1.2.3", { [map]: value }) } }),
      ),
    ).toThrow("Disallowed lockfile package");
  }
});

// Kills: rejecting ranges, wildcards, prereleases, or supported workspace and catalog references.
test.each([
  "1.2.3-alpha.0",
  "1",
  "1.2",
  "1.x",
  "1.X.*",
  "*",
  "^1.2",
  "~ 1.2",
  "=1.2.3",
  "  >=1.2.3  <2.0.0 || >3 <= 4  ",
  "1.2.3-alpha.0 - 2.x",
  "workspace:*",
  "workspace:^",
  "workspace:~",
  "workspace:1.0.0-beta.2",
  "catalog:",
  "catalog:build-tools",
])("accepts allowed dependency spec %s", async (spec) => {
  const dependencies = { gear: spec };
  expect(
    await settled(() =>
      check({
        member: { ...app, dependencies },
        workspaces: { "": { name: root.name }, [path]: { ...app, dependencies } },
        packages: { tool: tuple("tool", "1.2.3", { dependencies }) },
      }),
    ),
  ).not.toThrow();
});

// Kills: allowing case-folding collisions in root or member dependency maps.
test("rejects dependency names that differ only in case on either side", async () => {
  const dependencies = { gear: "1.2.3", Gear: "2.0.0" };
  expect(await settled(() => check({ manifest: { ...root, dependencies } }))).toThrow(
    "Disallowed workspace dependencies",
  );
  expect(
    await settled(() =>
      check({ workspaces: { "": { name: root.name }, [path]: { ...app, dependencies } } }),
    ),
  ).toThrow("Disallowed workspace dependencies");
});

// Kills: letting last-key-wins parsing hide an earlier manifest dependency map or name.
test("rejects repeated decoded manifest keys before comparing dependency maps", async () => {
  const duplicatedMap = String.raw`{"name":"root","workspaces":["packages/app"],"dependencies":{},"dependencie\u0073":{}}`;
  expect(await settled(() => check({ manifest: bytes(duplicatedMap) }))).toThrow(
    "Invalid package.json",
  );
  const duplicatedName = String.raw`{"name":"app","dependencies":{"gear":"1","g\u0065ar":"1"}}`;
  expect(
    await settled(() =>
      check({
        member: bytes(duplicatedName),
        workspaces: { "": { name: root.name }, [path]: { ...app, dependencies: { gear: "1" } } },
      }),
    ),
  ).toThrow("Invalid package.json");
});

// Kills: parsing manifests with the lockfile's trailing comma or escaped-character policy.
test("keeps strict JSON syntax and accepts legal characters outside dependency policy", async () => {
  expect(await settled(() => check({ member: bytes('{"name":"app",}') }))).toThrow(
    "Invalid package.json",
  );
  expect(
    await settled(() =>
      check({ member: bytes('{"name":"app","scripts":{"constructor":"printf \\u000a"}}') }),
    ),
  ).not.toThrow();
});

// Kills: comparing package keys case-sensitively or folding only the final component.
test("rejects package keys with equal full case-folded paths", async () => {
  expect(
    await settled(() =>
      checkPolicy({ packages: { "Parent/gear": tuple("gear"), "parent/Gear": tuple("Gear") } }),
    ),
  ).toThrow("Disallowed lockfile package");
  expect(
    await settled(() =>
      checkPolicy({ packages: { "one/Gear": tuple("Gear"), "two/gear": tuple("gear") } }),
    ),
  ).not.toThrow();
});

// Kills: accepting build metadata that Bun removes from the package version.
test("rejects tuple versions with build metadata, even when nested keys differ", async () => {
  expect(
    await settled(() =>
      checkPolicy({
        packages: { gear: tuple("gear"), "parent/gear": tuple("gear", "1.2.3+build") },
      }),
    ),
  ).toThrow("Disallowed lockfile package");
});

// Kills: accepting a syntactically valid SHA-1 digest as the only integrity proof.
test("rejects SHA-1-only package integrity", async () => {
  const sha1 = "sha1-" + "A".repeat(27) + "=";
  expect(
    await settled(() => checkPolicy({ packages: { gear: ["gear@1.2.3", "", {}, sha1] } })),
  ).toThrow("Disallowed lockfile package");
});

function policyField(key: string, spec: unknown): Record<string, unknown> {
  const entries = { gear: spec };
  return { [key]: key === "catalogs" ? { tools: entries } : entries };
}

// Kills: skipping one policy location or permitting workspace/catalog indirection in policy values.
test.each(policyFields)("checks all %s locations and permits only plain SemVer", async (key) => {
  for (const spec of ["https://example.org/gear.tgz", "workspace:*", "catalog:", null]) {
    const fields = policyField(key, spec);
    expect(await settled(() => check({ manifest: { ...root, ...fields } }))).toThrow(
      "Disallowed dependency policy",
    );
    expect(
      await settled(() =>
        check({ manifest: { ...root, workspaces: { ...root.workspaces, ...fields } } }),
      ),
    ).toThrow("Disallowed dependency policy");
    expect(await settled(() => checkPolicy({ policy: fields }))).toThrow(
      "Disallowed dependency policy",
    );
  }
  const safe = policyField(key, "~1.2.3");
  const override = key === "overrides" || key === "resolutions";
  const packages = { app: [`app@workspace:${path}`], gear: tuple("gear") };
  expect(
    await settled(() =>
      check({
        manifest: { ...root, ...safe },
        packages,
        policy: override ? { overrides: { gear: "~1.2.3" } } : safe,
      }),
    ),
  ).not.toThrow();
  expect(
    await settled(() =>
      check({
        manifest: { ...root, workspaces: { ...root.workspaces, ...safe } },
        packages,
        policy: override ? {} : safe,
      }),
    ),
  ).not.toThrow();
});

// Kills: accepting policy values in non-map containers or named catalogs that are not maps.
test.each(policyFields)("rejects malformed %s maps", async (key) => {
  for (const field of [null, [], { gear: {} }]) {
    // An empty named catalog is valid, so give the invalid one a non-map value.
    const value =
      key === "catalogs" && field !== null && !Array.isArray(field) ? { tools: [] } : field;
    expect(await settled(() => checkPolicy({ policy: { [key]: value } }))).toThrow(
      "Disallowed dependency policy",
    );
  }
});

// Kills: comparing only catalog types, one direction of membership, or only the default catalog.
test("requires identical default and named catalogs", async () => {
  const policy = { catalog: { gear: "~1.2.3" }, catalogs: { tools: { tool: "^2" } } };
  for (const drift of [
    {},
    { ...policy, catalog: { gear: "~1.2.4" } },
    { ...policy, catalog: { ...policy.catalog, spare: "1" } },
    { ...policy, catalogs: { tools: { tool: "^3" } } },
    { ...policy, catalogs: { other: { tool: "^2" } } },
    { ...policy, catalogs: { ...policy.catalogs, extra: { tool: "^2" } } },
  ]) {
    expect(await settled(() => check({ manifest: { ...root, ...policy }, policy: drift }))).toThrow(
      "Manifest and lockfile catalogs do not match",
    );
  }
  expect(await settled(() => check({ policy }))).toThrow(
    "Manifest and lockfile catalogs do not match",
  );
  expect(await settled(() => check({ manifest: { ...root, ...policy }, policy }))).not.toThrow();
});

// Kills: ignoring Bun's workspace catalog precedence or skipping validation of shadowed settings.
test("uses workspaces catalog settings ahead of top-level settings but validates both", async () => {
  const catalog = { gear: "1" };
  const workspaces = { ...root.workspaces, catalog };
  const manifest = {
    ...root,
    catalog: { gear: "2" },
    catalogs: { tools: { tool: "^2" } },
    workspaces,
  };
  expect(await settled(() => check({ manifest, policy: { catalog } }))).not.toThrow();
  expect(await settled(() => check({ manifest, policy: { catalog: manifest.catalog } }))).toThrow(
    "Manifest and lockfile catalogs do not match",
  );
  expect(
    await settled(() =>
      check({ manifest: { ...manifest, catalog: { gear: "file:gear" } }, policy: { catalog } }),
    ),
  ).toThrow("Disallowed dependency policy");
});

const nativePeer = "@typescript/native";
const nativeSpec = "npm:typescript@>=7.1.0-dev.20261009.1 || >=7.1.0-beta <7.1.0-dev";
const nativePeers = { [nativePeer]: nativeSpec };
const estree = "@typescript-eslint/typescript-estree";
const estreeKey = `@typescript-eslint/utils/${estree}`;

// Kills: rejecting the optional npm: peer alias Bun writes in nested registry tuple metadata.
test("accepts the Bun-written typescript-eslint 8.75.0 optional native peer", async () => {
  expect(
    await settled(() =>
      checkPolicy({
        packages: {
          [estreeKey]: tuple(estree, "8.75.0", {
            dependencies: {
              "@typescript-eslint/project-service": "8.75.0",
              "@typescript-eslint/tsconfig-utils": "8.75.0",
              "@typescript-eslint/types": "8.75.0",
              "@typescript-eslint/visitor-keys": "8.75.0",
              debug: "^4.4.3",
              minimatch: "^10.2.2",
              semver: "^7.7.3",
              tinyglobby: "^0.2.15",
              "ts-api-utils": "^2.5.0",
            },
            peerDependencies: { ...nativePeers, typescript: ">=4.8.4 <6.1.0" },
            optionalPeers: [nativePeer],
          }),
        },
      }),
    ),
  ).not.toThrow();
});

// Kills: accepting aliases for required peers, skipping optionalPeers validation, or widening alias targets.
test.each([
  { peerDependencies: nativePeers },
  { peerDependencies: nativePeers, optionalPeers: ["typescript"] },
  { peerDependencies: nativePeers, optionalPeers: [nativePeer.toUpperCase()] },
  { peerDependencies: nativePeers, optionalPeers: nativePeer },
  { peerDependencies: nativePeers, optionalPeers: [nativePeer, "@demo/.."] },
  { optionalPeers: [null] },
  { optionalPeers: null },
  { peerDependencies: { [nativePeer]: "npm:@demo/../typescript@7" }, optionalPeers: [nativePeer] },
  {
    peerDependencies: { [nativePeer]: "npm:@demo/typescript@latest" },
    optionalPeers: [nativePeer],
  },
  { peerDependencies: { [nativePeer]: "npm:typescript@workspace:*" }, optionalPeers: [nativePeer] },
  { peerDependencies: { [nativePeer]: "npm:typescript" }, optionalPeers: [nativePeer] },
  { dependencies: nativePeers, optionalPeers: [nativePeer] },
  { devDependencies: nativePeers, optionalPeers: [nativePeer] },
  { optionalDependencies: nativePeers, optionalPeers: [nativePeer] },
])("rejects tuple metadata outside the optional peer alias exception", async (metadata) => {
  expect(
    await settled(() =>
      checkPolicy({ packages: { [estreeKey]: tuple(estree, "8.75.0", metadata) } }),
    ),
  ).toThrow("Disallowed lockfile package");
});

// Kills: reusing the metadata-only npm: exception for a workspace or its manifest.
test("rejects optional peer aliases independently in both workspace inputs", async () => {
  expect(
    await settled(() =>
      check({
        manifest: {
          ...root,
          peerDependencies: nativePeers,
          peerDependenciesMeta: {
            [nativePeer]: { optional: true },
          },
        },
      }),
    ),
  ).toThrow("Disallowed workspace dependencies");
  expect(
    await settled(() =>
      checkPolicy({
        workspaces: { "": { peerDependencies: nativePeers, optionalPeers: [nativePeer] } },
      }),
    ),
  ).toThrow("Disallowed workspace dependencies");
});

const overridePackages = {
  app: [`app@workspace:${path}`],
  "app/@demo/gear": tuple("@demo/gear"),
};
const overrides = { "@demo/gear": " ~1.2.3 " };
const overrideMismatch = "Manifest and lockfile overrides do not match";

// Kills: comparing overrides in only one direction, comparing only names, or misreading resolutions.
test.each([
  { manifest: { ...root, overrides } },
  { policy: { overrides } },
  { manifest: { ...root, resolutions: overrides } },
  { manifest: { ...root, overrides }, policy: { overrides: { "@demo/gear": "1.2.4" } } },
])("rejects drift between Bun's effective overrides and the lockfile", async (fields) => {
  expect(await settled(() => check({ packages: overridePackages, ...fields }))).toThrow(
    overrideMismatch,
  );
});

// Kills: treating lockfile resolutions as a synonym for lockfile overrides.
test("rejects resolutions in Bun lockfiles even when empty", async () => {
  expect(await settled(() => checkPolicy({ policy: { resolutions: {} } }))).toThrow(
    "Disallowed dependency policy",
  );
});

// Kills: accepting overrides that name no tuple or match only the unscoped suffix of a scoped tuple.
test.each(["gear", "@demo/missing", "@demo/Gear"])(
  "rejects an equal override for absent package %s",
  async (name) => {
    const absent = { [name]: "1.2.3" };
    expect(
      await settled(() =>
        check({
          manifest: { ...root, overrides: absent },
          policy: { overrides: absent },
          packages: overridePackages,
        }),
      ),
    ).toThrow("Disallowed dependency policy");
  },
);

// Kills: merging overrides with resolutions, ignoring an empty overrides map, or failing to normalize **/.
test.each([
  {
    manifest: { ...root, overrides, resolutions: { app: "2.0.0", "@demo/gear": "^2" } },
    policy: { overrides },
  },
  { manifest: { ...root, resolutions: { "**/@demo/gear": " ~1.2.3 " } }, policy: { overrides } },
  {
    manifest: { ...root, overrides: { "**/**/@demo/gear": "^2", "**/@demo/gear": " ~1.2.3 " } },
    policy: { overrides },
  },
  { manifest: { ...root, overrides: {}, resolutions: { "@demo/gear": "^2" } } },
])("accepts Bun's canonical effective override map", async (fields) => {
  expect(await settled(() => check({ packages: overridePackages, ...fields }))).not.toThrow();
});

// Kills: treating a noncanonical lockfile selector as if Bun had written a plain package name.
test("normalizes manifest selectors but rejects their noncanonical lockfile spelling", async () => {
  const resolutions = { "**/@demo/gear": "1.2.3" };
  expect(
    await settled(() =>
      check({
        manifest: { ...root, resolutions },
        packages: overridePackages,
        policy: { overrides: resolutions },
      }),
    ),
  ).toThrow("Disallowed dependency policy");
});

// Kills: using JavaScript integer-key enumeration instead of Bun's last selector in source order.
test.each([
  ['{"**/123":"~1","123":"^1"}', "^1", "~1"],
  ['{"123":"^1","**/123":"~1"}', "~1", "^1"],
])(
  "resolves numeric-name selectors in manifest source order",
  async (selectors, expected, wrong) => {
    const manifest = bytes(`{"name":"root","workspaces":["${path}"],"overrides":${selectors}}`);
    const packages = { ...overridePackages, "123": tuple("123") };
    expect(
      await settled(() =>
        check({ manifest, packages, policy: { overrides: { "123": expected } } }),
      ),
    ).not.toThrow();
    expect(
      await settled(() => check({ manifest, packages, policy: { overrides: { "123": wrong } } })),
    ).toThrow(overrideMismatch);
  },
);

const peerDependencies = { gear: "^1", tool: "^2" };
const peerDependenciesMeta = { gear: { optional: true }, tool: { optional: false } };
const optionalPeerMismatch = "Manifest and lockfile workspace do not match";

// Kills: comparing only the root or member, ignoring set membership, or treating false as optional.
test.each([undefined, ["tool"], ["gear", "tool"], []].map((optionalPeers) => ({ optionalPeers })))(
  "checks optional peer drift for root and member",
  async ({ optionalPeers }) => {
    expect(
      await settled(() =>
        check({
          manifest: { ...root, peerDependencies, peerDependenciesMeta },
          workspaces: { "": { name: root.name, peerDependencies, optionalPeers }, [path]: app },
        }),
      ),
    ).toThrow(optionalPeerMismatch);
    expect(
      await settled(() =>
        check({
          member: { ...app, peerDependencies, peerDependenciesMeta },
          workspaces: {
            "": { name: root.name },
            [path]: { ...app, peerDependencies, optionalPeers },
          },
        }),
      ),
    ).toThrow(optionalPeerMismatch);
  },
);

// Kills: treating non-boolean peer metadata as false or coercing it to true.
test.each(["true", null, 1, {}])("requires boolean optional peer metadata", async (optional) => {
  expect(
    await settled(() =>
      check({
        member: { ...app, peerDependencies, peerDependenciesMeta: { gear: { optional } } },
        workspaces: { "": { name: root.name }, [path]: { ...app, peerDependencies } },
      }),
    ),
  ).toThrow("Disallowed workspace optional peers");
});

// Kills: requiring optionalPeers arrays to be ordered or ignoring Bun's implicit wildcard peer.
test("matches optional peer sets and accepts Bun's implied wildcard peer dependency", async () => {
  expect(
    await settled(() =>
      check({
        member: {
          ...app,
          peerDependencies,
          peerDependenciesMeta: { ...peerDependenciesMeta, spare: { optional: true } },
        },
        workspaces: {
          "": { name: root.name, optionalPeers: [] },
          [path]: {
            ...app,
            peerDependencies: { ...peerDependencies, spare: "*" },
            optionalPeers: ["spare", "gear"],
          },
        },
      }),
    ),
  ).not.toThrow();
});

// Kills: validating optionalPeers only on registry tuples or ignoring invalid peer names.
test.each([null, "gear", [42], ["@demo/.."]].map((optionalPeers) => ({ optionalPeers })))(
  "rejects malformed locked workspace optionalPeers",
  async ({ optionalPeers }) => {
    expect(await settled(() => checkPolicy({ workspaces: { "": { optionalPeers } } }))).toThrow(
      "Disallowed workspace optional peers",
    );
  },
);

// Kills: passing unrecognized fields into Bun's workspace change detection.
test.each(["peerDependenciesMeta", "overrides", "unknown"])(
  "rejects unknown lockfile workspace key %s",
  async (key) => {
    expect(await settled(() => checkPolicy({ workspaces: { "": { [key]: {} } } }))).toThrow(
      "Disallowed lockfile workspace key",
    );
  },
);

// Kills: excluding bin or the binDir key Bun writes for directories.bin.
test.each([{ bin: { app: "./cli.js" } }, { binDir: "bin" }])(
  "allows Bun-written workspace executable fields",
  async (fields) => {
    expect(
      await settled(() =>
        check({
          workspaces: { "": { name: root.name }, [path]: { ...app, version: "1.0.0", ...fields } },
        }),
      ),
    ).not.toThrow();
  },
);

// Kills: checking only that the path exists, without binding the tuple name to its member.
test("rejects a workspace tuple with the wrong name at a declared member path", async () => {
  expect(await settled(() => check({ packages: { other: [`other@workspace:${path}`] } }))).toThrow(
    "Disallowed lockfile package",
  );
});
