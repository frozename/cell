import { parseBunLock, validateDependencyInputs, validateLockfilePolicy } from "@cell/executor";
import { expect, test } from "bun:test";

import { bytes, digest, integrity, origin } from "./fixture.js";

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
}: Case = {}): void {
  const lock = encode({ lockfileVersion: 2, workspaces, packages, ...policy });
  validateDependencyInputs(
    {
      lockfile: { name: "bun.lock", bytes: lock },
      rootManifest: manifest instanceof Uint8Array ? manifest : encode(manifest),
      members: [{ path, manifest: member instanceof Uint8Array ? member : encode(member) }],
    },
    digest(lock),
    [origin],
  );
}

function checkPolicy({ workspaces = {}, packages = {}, policy = {} }: Case): void {
  const lock = parseBunLock(encode({ lockfileVersion: 2, workspaces, packages, ...policy }));
  validateLockfilePolicy(lock, [], [origin]);
}

// Kills: comparing only one workspace, ignoring a dependency map, or comparing only its size or keys.
test.each(maps)("requires exact root and member %s maps", (map) => {
  const original = { gear: "1.2.3", tool: "^2" };
  for (const drift of [{ gear: "1.2.4", tool: "^2" }, { gear: "1.2.3", part: "^2" }, {}]) {
    expect(() => {
      check({
        manifest: { ...root, [map]: original },
        workspaces: { "": { name: root.name, [map]: drift }, [path]: app },
      });
    }).toThrow("Manifest and lockfile workspace do not match");
    expect(() => {
      check({
        member: { ...app, [map]: drift },
        workspaces: { "": { name: root.name }, [path]: { ...app, [map]: original } },
      });
    }).toThrow("Manifest and lockfile workspace do not match");
  }
});

// Kills: merging dependency maps before comparison or comparing their keys in insertion order.
test("compares map sections separately and ignores key insertion order", () => {
  const dependencies = { tool: "1.2.3", gear: "^2" };
  expect(() => {
    check({
      manifest: { ...root, dependencies },
      workspaces: { "": { name: root.name, devDependencies: dependencies }, [path]: app },
    });
  }).toThrow("Manifest and lockfile workspace do not match");
  expect(() => {
    check({
      manifest: { ...root, dependencies, devDependencies: {} },
      workspaces: {
        "": { name: root.name, dependencies: { gear: "^2", tool: "1.2.3" } },
        [path]: app,
      },
    });
  }).not.toThrow();
});

// Kills: accepting missing or mismatched workspace names or treating a missing root entry as a match.
test("checks root and member workspace identity separately from dependency contents", () => {
  for (const workspaces of [
    { "": { name: "other" }, [path]: app },
    { "": { name: root.name }, [path]: { name: "App" } },
    { "": {}, [path]: app },
    { "": { name: root.name }, [path]: {} },
    { [path]: app },
  ]) {
    expect(() => {
      check({ workspaces });
    }).toThrow("Manifest and lockfile workspace do not match");
  }
  expect(() => {
    check({ manifest: { workspaces: root.workspaces }, workspaces: { "": {}, [path]: app } });
  }).not.toThrow();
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
test.each(badSpecs)("rejects dependency spec %p even when both sources agree", (spec) => {
  const dependencies = { gear: spec };
  expect(() => {
    check({
      manifest: { ...root, dependencies },
      workspaces: { "": { name: root.name, dependencies }, [path]: app },
    });
  }).toThrow("Disallowed workspace dependencies");
});

// Kills: skipping manifest-side or lockfile-side map validation, or accepting a malformed map.
test.each([null, [], "1.2.3", { gear: "latest" }].map((map) => ({ map })))(
  "rejects invalid maps independently in each input",
  ({ map }) => {
    expect(() => {
      check({ member: { ...app, dependencies: map } });
    }).toThrow("Disallowed workspace dependencies");
    expect(() => {
      checkPolicy({ workspaces: { "": { dependencies: map } } });
    }).toThrow("Disallowed workspace dependencies");
  },
);

// Kills: validating tuple shape without validating dependency maps in registry tuple metadata.
test.each(maps)("checks tuple metadata %s specs, map shape and case collisions", (map) => {
  for (const value of [{ gear: "file:gear" }, [], { gear: "1.2.3", Gear: "2.0.0" }]) {
    expect(() => {
      checkPolicy({ packages: { tool: tuple("tool", "1.2.3", { [map]: value }) } });
    }).toThrow("Disallowed lockfile package");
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
])("accepts allowed dependency spec %s", (spec) => {
  const dependencies = { gear: spec };
  expect(() => {
    check({
      member: { ...app, dependencies },
      workspaces: { "": { name: root.name }, [path]: { ...app, dependencies } },
      packages: { tool: tuple("tool", "1.2.3", { dependencies }) },
    });
  }).not.toThrow();
});

// Kills: allowing case-folding collisions in root or member dependency maps.
test("rejects dependency names that differ only in case on either side", () => {
  const dependencies = { gear: "1.2.3", Gear: "2.0.0" };
  expect(() => {
    check({ manifest: { ...root, dependencies } });
  }).toThrow("Disallowed workspace dependencies");
  expect(() => {
    check({ workspaces: { "": { name: root.name }, [path]: { ...app, dependencies } } });
  }).toThrow("Disallowed workspace dependencies");
});

// Kills: letting last-key-wins parsing hide an earlier manifest dependency map or name.
test("rejects repeated decoded manifest keys before comparing dependency maps", () => {
  const duplicatedMap = String.raw`{"name":"root","workspaces":["packages/app"],"dependencies":{},"dependencie\u0073":{}}`;
  expect(() => {
    check({ manifest: bytes(duplicatedMap) });
  }).toThrow("Invalid package.json");
  const duplicatedName = String.raw`{"name":"app","dependencies":{"gear":"1","g\u0065ar":"1"}}`;
  expect(() => {
    check({
      member: bytes(duplicatedName),
      workspaces: { "": { name: root.name }, [path]: { ...app, dependencies: { gear: "1" } } },
    });
  }).toThrow("Invalid package.json");
});

// Kills: parsing manifests with the lockfile's trailing comma or escaped-character policy.
test("keeps strict JSON syntax and accepts legal characters outside dependency policy", () => {
  expect(() => {
    check({ member: bytes('{"name":"app",}') });
  }).toThrow("Invalid package.json");
  expect(() => {
    check({ member: bytes('{"name":"app","scripts":{"constructor":"printf \\u000a"}}') });
  }).not.toThrow();
});

// Kills: comparing package keys case-sensitively or folding only the final component.
test("rejects package keys with equal full case-folded paths", () => {
  expect(() => {
    checkPolicy({ packages: { "Parent/gear": tuple("gear"), "parent/Gear": tuple("Gear") } });
  }).toThrow("Disallowed lockfile package");
  expect(() => {
    checkPolicy({ packages: { "one/Gear": tuple("Gear"), "two/gear": tuple("gear") } });
  }).not.toThrow();
});

// Kills: accepting build metadata that Bun removes from the package version.
test("rejects tuple versions with build metadata, even when nested keys differ", () => {
  expect(() => {
    checkPolicy({ packages: { gear: tuple("gear"), "parent/gear": tuple("gear", "1.2.3+build") } });
  }).toThrow("Disallowed lockfile package");
});

// Kills: accepting a syntactically valid SHA-1 digest as the only integrity proof.
test("rejects SHA-1-only package integrity", () => {
  const sha1 = "sha1-" + "A".repeat(27) + "=";
  expect(() => {
    checkPolicy({ packages: { gear: ["gear@1.2.3", "", {}, sha1] } });
  }).toThrow("Disallowed lockfile package");
});

function policyField(key: string, spec: unknown): Record<string, unknown> {
  const entries = { gear: spec };
  return { [key]: key === "catalogs" ? { tools: entries } : entries };
}

// Kills: skipping one policy location or permitting workspace/catalog indirection in policy values.
test.each(policyFields)("checks all %s locations and permits only plain SemVer", (key) => {
  for (const spec of ["https://example.org/gear.tgz", "workspace:*", "catalog:", null]) {
    const fields = policyField(key, spec);
    expect(() => {
      check({ manifest: { ...root, ...fields } });
    }).toThrow("Disallowed dependency policy");
    expect(() => {
      check({ manifest: { ...root, workspaces: { ...root.workspaces, ...fields } } });
    }).toThrow("Disallowed dependency policy");
    expect(() => {
      checkPolicy({ policy: fields });
    }).toThrow("Disallowed dependency policy");
  }
  const safe = policyField(key, "~1.2.3");
  expect(() => {
    check({ manifest: { ...root, ...safe }, policy: safe });
  }).not.toThrow();
  expect(() => {
    check({ manifest: { ...root, workspaces: { ...root.workspaces, ...safe } }, policy: safe });
  }).not.toThrow();
});

// Kills: accepting policy values in non-map containers or named catalogs that are not maps.
test.each(policyFields)("rejects malformed %s maps", (key) => {
  for (const field of [null, [], { gear: {} }]) {
    // An empty named catalog is valid, so give the invalid one a non-map value.
    const value =
      key === "catalogs" && field !== null && !Array.isArray(field) ? { tools: [] } : field;
    expect(() => {
      checkPolicy({ policy: { [key]: value } });
    }).toThrow("Disallowed dependency policy");
  }
});

// Kills: comparing only catalog types, one direction of membership, or only the default catalog.
test("requires identical default and named catalogs", () => {
  const policy = { catalog: { gear: "~1.2.3" }, catalogs: { tools: { tool: "^2" } } };
  for (const drift of [
    {},
    { ...policy, catalog: { gear: "~1.2.4" } },
    { ...policy, catalog: { ...policy.catalog, spare: "1" } },
    { ...policy, catalogs: { tools: { tool: "^3" } } },
    { ...policy, catalogs: { other: { tool: "^2" } } },
    { ...policy, catalogs: { ...policy.catalogs, extra: { tool: "^2" } } },
  ]) {
    expect(() => {
      check({ manifest: { ...root, ...policy }, policy: drift });
    }).toThrow("Manifest and lockfile catalogs do not match");
  }
  expect(() => {
    check({ policy });
  }).toThrow("Manifest and lockfile catalogs do not match");
  expect(() => {
    check({ manifest: { ...root, ...policy }, policy });
  }).not.toThrow();
});

// Kills: ignoring Bun's workspace catalog precedence or skipping validation of shadowed settings.
test("uses workspaces catalog settings ahead of top-level settings but validates both", () => {
  const catalog = { gear: "1" };
  const workspaces = { ...root.workspaces, catalog };
  const manifest = {
    ...root,
    catalog: { gear: "2" },
    catalogs: { tools: { tool: "^2" } },
    workspaces,
  };
  expect(() => {
    check({ manifest, policy: { catalog } });
  }).not.toThrow();
  expect(() => {
    check({ manifest, policy: { catalog: manifest.catalog } });
  }).toThrow("Manifest and lockfile catalogs do not match");
  expect(() => {
    check({ manifest: { ...manifest, catalog: { gear: "file:gear" } }, policy: { catalog } });
  }).toThrow("Disallowed dependency policy");
});
