import {
  DEFAULT_DEPENDENCY_INPUT_LIMITS,
  type DependencyInputs,
  expandMembers,
  type MemberDirectory,
  parseMemberPatterns,
} from "@cell/executor";
import { expect, test } from "bun:test";

import {
  bytes,
  digest,
  inputs,
  integrity,
  lockfile,
  memberPaths,
  origin,
  workspaceInputsV2,
  workspaceLockfileV2,
} from "./fixture.js";
import {
  parseBunLock,
  selectLockfile,
  settled,
  validateDependencyInputs,
  validateLockfilePolicy,
} from "./paced.js";

const binary = bytes("synthetic binary");
const both = { text: lockfile.bytes, binary };
const requestDigest = digest(lockfile.bytes);

// Kills: choosing bun.lockb ahead of bun.lock, or falling back after a text digest mismatch.
test("text lockfile wins even when the binary digest matches", async () => {
  expect(await selectLockfile(both, requestDigest)).toEqual(lockfile);
  expect(await settled(() => selectLockfile(both, digest(binary)))).toThrow(
    "Lockfile digest does not match",
  );
});

// Kills: accepting binary lockfiles, or checking binary policy before the digest.
test("the binary fallback is digest-checked before policy refusal", async () => {
  expect(await settled(() => selectLockfile({ binary }, digest(binary)))).toThrow(
    "binary lockfile unsupported",
  );
  expect(await settled(() => selectLockfile({ binary }, requestDigest))).toThrow(
    "Lockfile digest does not match",
  );
});

// Kills: treating the missing-lockfile case like a valid empty lockfile.
test("a missing lockfile is refused before the digest check", async () => {
  expect(await settled(() => selectLockfile({}, requestDigest))).toThrow("Lockfile is missing");
});

// Kills: stripping commas inside strings or failing to accept valid trailing commas.
test("Bun trailing commas are allowed only in arrays and objects, not modified inside strings", async () => {
  expect(await parseBunLock(lockfile.bytes)).toMatchObject({
    lockfileVersion: 1,
    configVersion: 1,
  });
  expect(
    await parseBunLock(
      bytes(
        String.raw`{"lockfileVersion":1,"workspaces":{},"packages":{},"catalog":{"example":"// ,] \" ,}"},}`,
      ),
    ),
  ).toMatchObject({
    catalog: { example: '// ,] " ,}' },
  });
});

const malformed = [
  '{"lockfileVersion":3,"workspaces":{},"packages":{}}',
  '{"lockfileVersion":"1","workspaces":{},"packages":{}}',
  '{"lockfileVersion":1,/* comment */"workspaces":{},"packages":{}}',
  '{"lockfileVersion":1,\n// comment\n"workspaces":{},"packages":{}}',
  '{"lockfileVersion":1,"workspaces":{},"packages":{},"patchedDependencies":null}',
  '{"lockfileVersion":1,"workspaces":{},"packages":{},"unknown":0}',
  '{"lockfileVersion":1,"workspaces":{,},"packages":{}}',
  '{"lockfileVersion":1,"workspaces":{},"packages":{"bad":[,]}}',
  '{"lockfileVersion":1,"workspaces":{},"packages":{"bad":[1,,]}}',
  '{"lockfileVersion":1,"workspaces":[],"packages":{}}',
  '{"lockfileVersion":1,"workspaces":{},"packages":[]}',
];

// Kills: widening the Bun lockfile dialect or accepting an unknown top-level key or shape.
test.each(malformed)("Bun parser rejects %s", async (source) => {
  expect(await settled(() => parseBunLock(bytes(source)))).toThrow();
});

const lockHeader = '"lockfileVersion":1,"workspaces":{},"packages":{}';

// Kills: rejecting Bun's v2 output, rewriting its version, or rejecting its matching manifests.
test("policy accepts the workspace lockfile format emitted by Bun 1.4.3", async () => {
  const lock = await parseBunLock(workspaceLockfileV2);
  expect(lock).toMatchObject({ lockfileVersion: 2, configVersion: 1 });
  expect(
    await settled(() => validateLockfilePolicy(lock, ["packages/app", "packages/lib"], [])),
  ).not.toThrow();
  expect(
    await validateDependencyInputs(workspaceInputsV2, digest(workspaceLockfileV2), []),
  ).toEqual(workspaceInputsV2);
});

// Kills: treating a mathematically equivalent or rounded JSON number as an exact version token.
test.each(["1.0", "2.0", "1e0", "2E+0", "1.0000000000000001"])(
  "Bun parser rejects the non-integer lockfile version token %s",
  async (token) => {
    expect(
      await settled(() =>
        parseBunLock(bytes(`{"lockfileVersion":${token},"workspaces":{},"packages":{}}`)),
      ),
    ).toThrow("Unsupported Bun lockfile version");
  },
);

// Kills: tracking a nested version token instead of the decoded root version property.
test("only the root lockfileVersion has a token constraint", async () => {
  const source = String.raw`{"lockfileVersi\u006fn": 1 ,"workspaces":{},"packages":{},"catalog":{"lockfileVersion":2.0}}`;
  expect(await parseBunLock(bytes(source))).toMatchObject({
    lockfileVersion: 1,
    catalog: { lockfileVersion: 2 },
  });
});

// Kills: ignoring configVersion or allowing a linker layout other than version 0 or 1.
test.each(["2", "-1", "0.5", "-0", "0.0", "1e0", "null", "true", '"1"'])(
  "Bun parser rejects configVersion %s",
  async (token) => {
    expect(
      await settled(() => parseBunLock(bytes(`{${lockHeader},"configVersion":${token}}`))),
    ).toThrow("Unsupported Bun config version");
  },
);

// Kills: refusing configVersion 0 or giving an absent configVersion a different default.
test("Bun parser accepts the hoisted config version explicitly and by default", async () => {
  expect((await parseBunLock(bytes(`{${lockHeader},"configVersion":0}`))).configVersion).toBe(0);
  expect((await parseBunLock(bytes(`{${lockHeader}}`))).configVersion).toBe(0);
});

const duplicateKeys = [
  ["packages", `{${lockHeader},"packages":{}}`],
  ["workspaces", `{${lockHeader},"workspaces":{}}`],
  ["lockfileVersion", `{"lockfileVersion":2,${lockHeader}}`],
  ["escaped packages", String.raw`{${lockHeader},"pack\u0061ges":{}}`],
  ["nested gear", `{${lockHeader},"catalog":[{"gear":"1","gear":"2"}]}`],
] as const;

// Kills: accepting a duplicate decoded key at the root or inside a container.
test.each(duplicateKeys)("Bun parser rejects the duplicate %s key", async (_label, source) => {
  expect(await settled(() => parseBunLock(bytes(source)))).toThrow("Invalid Bun lockfile");
});

function nestedLock(depth: number): Uint8Array {
  const arrays = depth - 1;
  return bytes(`{${lockHeader},"catalog":${"[".repeat(arrays)}null${"]".repeat(arrays)}}`);
}

// Kills: allowing more than 64 nested containers or rejecting the permitted boundary.
test("Bun parser caps container depth at 64 including the root", async () => {
  expect((await parseBunLock(nestedLock(64))).lockfileVersion).toBe(1);
  expect(await settled(() => parseBunLock(nestedLock(65)))).toThrow("Invalid Bun lockfile");
});

// Kills: accepting prototype-related keys into ordinary objects.
test.each(["__proto__", "constructor", "prototype"])(
  "Bun parser rejects nested prototype key %s",
  async (key) => {
    expect(
      await settled(() => parseBunLock(bytes(`{${lockHeader},"catalog":{"${key}":{}}}`))),
    ).toThrow("Invalid Bun lockfile");
  },
);

// Kills: implementing an incomplete JSON value grammar or leaving escapes undecoded.
test("Bun parser decodes JSON escapes and preserves all JSON value types", async () => {
  const source = String.raw`{${lockHeader},"catalog":{"g\u0065ar":["\uD83D\uDE80\t\n\r\b\f\"\\\/",-1.25e+2,true,false,null,],},}`;
  expect(await parseBunLock(bytes(source))).toMatchObject({
    catalog: { gear: ['🚀\t\n\r\b\f"\\/', -125, true, false, null] },
  });
});

// Kills: admitting unpaired UTF-16 surrogates or Unicode-escaped C0 controls in keys or values.
test.each(["d800", "Dfff", "D83D\\u0041", "0000", "000A", "001f"])(
  "Bun parser rejects disallowed Unicode escape %s in both keys and values",
  async (escape) => {
    const token = String.raw`"a\u${escape}z"`;
    expect(
      await settled(() => parseBunLock(bytes(`{${lockHeader},"catalog":{${token}:true}}`))),
    ).toThrow("Invalid Bun lockfile");
    expect(
      await settled(() => parseBunLock(bytes(`{${lockHeader},"catalog":[${token}]}`))),
    ).toThrow("Invalid Bun lockfile");
  },
);

// Kills: mistaking an escaped backslash for a Unicode escape, or rejecting characters above C0.
test("Bun parser distinguishes literal Unicode escape text from decoded escapes", async () => {
  const source = String.raw`{${lockHeader},"catalog":{"\uD83D\uDE80":"\\u0000\u0020"}}`;
  expect(await parseBunLock(bytes(source))).toMatchObject({ catalog: { "🚀": "\\u0000 " } });
});

// Kills: accepting partial tokens, invalid escapes or extra input after a valid object.
test.each(["01", "-.1", "1.", "1e+", "truefalse", String.raw`"\x00"`, '"" ""'])(
  "Bun parser rejects malformed JSON value %s",
  async (value) => {
    expect(await settled(() => parseBunLock(bytes(`{${lockHeader},"catalog":${value}}`)))).toThrow(
      "Invalid Bun lockfile",
    );
  },
);

// Kills: parsing a valid initial object while ignoring a trailing token.
test("Bun parser rejects a second root value", async () => {
  expect(await settled(() => parseBunLock(bytes(`{${lockHeader}}{}`)))).toThrow(
    "Invalid Bun lockfile",
  );
});

// Kills: replacing malformed UTF-8 instead of rejecting it.
test("the parser rejects malformed UTF-8 inside an otherwise valid string", async () => {
  const invalid = Uint8Array.from(
    bytes('{"lockfileVersion":1,"workspaces":{},"packages":{},"catalog":"x"}'),
  );
  invalid[invalid.length - 3] = 255;
  expect(await settled(() => parseBunLock(invalid))).toThrow("Invalid Bun lockfile");
});

// Kills: refusing valid workspace tuples, configured URLs, empty registries or SemVer prereleases.
test("policy accepts a synthetic root and three workspaces, including a nested glob member", async () => {
  const validated = await validateDependencyInputs(inputs, requestDigest, [origin]);
  expect(validated.lockfile).toEqual(lockfile);
  expect(validated.members.map(({ path }) => path)).toEqual(memberPaths);
  expect(validated.rootManifest).toEqual(inputs.rootManifest);
});

const invalidTuples: unknown[] = [
  ["gear@github:sample/project#abcdef", "", {}, integrity],
  ["gear@git+https://example.org/sample/project.git", "", {}, integrity],
  ["gear@file:../gear", "", {}, integrity],
  ["gear@link:../gear", "", {}, integrity],
  ["gear@http://registry.example.org/gear.tgz", "", {}, integrity],
  ["gear@https://registry.example.org/gear.tgz", "", {}, integrity],
  ["gear@1.2.3", "", {}],
  ["gear@1.2.3", "", {}, "sha256-AAAA"],
  ["gear@1.2.3", "", {}, integrity + "\n"],
  ["gear@1.2.3", "https://other.example.org/gear/-/gear-1.2.3.tgz", {}, integrity],
  ["gear@1.2.3", "https://registry.example.org:8443/gear/-/gear-1.2.3.tgz", {}, integrity],
  [
    "gear@1.2.3",
    "https://registry.example.org.evil.example.org/gear/-/gear-1.2.3.tgz",
    {},
    integrity,
  ],
  ["gear@workspace:packages/not-declared"],
  ["gear@workspace:packages/alpha", "", {}, integrity],
  ["gear@^1.2.3", "", {}, integrity],
  ["gear@01.2.3", "", {}, integrity],
  ["gear@1.2.3-01", "", {}, integrity],
  ["gear@1.2.3", "", 4, integrity],
  { version: "1.2.3" },
];

// Kills: accepting an unproved package source, invalid tuple shape or weaker integrity.
test.each(invalidTuples.map((tuple) => ({ tuple })))(
  "policy rejects a disallowed package tuple",
  async ({ tuple }) => {
    const lock = await parseBunLock(lockfile.bytes);
    expect(
      await settled(() =>
        validateLockfilePolicy(
          { ...lock, packages: { ...lock.packages, gear: tuple } },
          memberPaths,
          [origin],
        ),
      ),
    ).toThrow("Disallowed lockfile package");
  },
);

// Kills: accepting dot or dot-dot package path components.
test.each([".", "..", "@../..", "@scope/..", "@../name", "@scope/."])(
  "policy rejects the package name %s",
  async (name) => {
    const lock = await parseBunLock(lockfile.bytes);
    expect(
      await settled(() =>
        validateLockfilePolicy(
          { ...lock, packages: { [name]: [`${name}@1.2.3`, "", {}, integrity] } },
          memberPaths,
          [origin],
        ),
      ),
    ).toThrow("Disallowed lockfile package");
  },
);

// Kills: rejecting dots inside a valid package component.
test("policy accepts dots inside a package name", async () => {
  const lock = await parseBunLock(lockfile.bytes);
  expect(
    await settled(() =>
      validateLockfilePolicy(
        {
          ...lock,
          packages: { "@demo/tiny..gear": ["@demo/tiny..gear@1.2.3", "", {}, integrity] },
        },
        memberPaths,
        [origin],
      ),
    ),
  ).not.toThrow();
});

const canonicalGear = `${origin}/gear/-/gear-1.2.3.tgz`;
const canonicalScopedGear = `${origin}/@demo/gear/-/gear-1.2.3.tgz`;

async function validatePackages(packages: Record<string, unknown>): Promise<void> {
  const lock = await parseBunLock(
    bytes(JSON.stringify({ lockfileVersion: 1, workspaces: {}, packages })),
  );
  await validateLockfilePolicy(lock, [], [origin]);
}

// Kills: accepting an origin match or a normalized URL instead of a literal name/version binding.
test.each([
  `${origin}/other/-/other-1.2.3.tgz`,
  `${origin}/gear/-/gear-9.0.0.tgz`,
  `${canonicalGear}?x=1`,
  `${canonicalGear}#tag`,
  canonicalGear.replace("://", "://reader@"),
  canonicalGear.replace("://", "://@"),
  canonicalGear.replace("/gear/", "/%67ear/"),
  canonicalGear.replace("/-/", "/extra/../-/"),
  canonicalGear.replace("registry", "REGISTRY"),
  canonicalGear.replace("https:", "http:"),
  `${canonicalGear}/`,
])("policy rejects noncanonical tarball URL %s", async (url) => {
  expect(
    await settled(() => validatePackages({ gear: ["gear@1.2.3", url, {}, integrity] })),
  ).toThrow("Disallowed lockfile package");
});

// Kills: dropping the scope from a registry path or retaining it in the tarball basename.
test("policy binds scoped registry tarballs to the full name and unscoped basename", async () => {
  expect(
    await settled(() =>
      validatePackages({ "@demo/gear": ["@demo/gear@1.2.3", canonicalScopedGear, {}, integrity] }),
    ),
  ).not.toThrow();
  expect(
    await settled(() =>
      validatePackages({ "@demo/gear": ["@demo/gear@1.2.3", canonicalGear, {}, integrity] }),
    ),
  ).toThrow("Disallowed lockfile package");
  expect(
    await settled(() =>
      validatePackages({
        "@demo/gear": [
          "@demo/gear@1.2.3",
          `${origin}/@demo/gear/-/@demo/gear-1.2.3.tgz`,
          {},
          integrity,
        ],
      }),
    ),
  ).toThrow("Disallowed lockfile package");
});

// Kills: rejecting all nested keys or splitting scoped package names into separate packages.
test("policy accepts canonical top-level and nested package keys, including scoped parents", async () => {
  expect(
    await settled(() =>
      validatePackages({
        gear: ["gear@1.2.3", canonicalGear, {}, integrity],
        "parent/gear": ["gear@1.2.3", "", {}, integrity],
        "@demo/parent/gear": ["gear@1.2.3", "", {}, integrity],
        "parent/@demo/gear": ["@demo/gear@1.2.3", canonicalScopedGear, {}, integrity],
        "@demo/parent/child/@demo/gear": ["@demo/gear@1.2.3", "", {}, integrity],
      }),
    ),
  ).not.toThrow();
});

// Kills: validating tuples without binding their names to the complete leaf package key.
test.each([
  ["alias", "gear"],
  ["parent/alias", "gear"],
  ["parentgear", "gear"],
  ["parent/aliasgear", "gear"],
  ["@demo/gear", "gear"],
  ["parent/@demo/gear", "gear"],
  ["parent/@other/gear", "@demo/gear"],
])("policy rejects package key %s for tuple name %s", async (key, name) => {
  expect(
    await settled(() => validatePackages({ [key]: [`${name}@1.2.3`, "", {}, integrity] })),
  ).toThrow("Disallowed lockfile package");
});

// Kills: binding registry keys but allowing aliases for workspace tuples.
test("policy rejects a workspace tuple under an alias", async () => {
  const lock = await parseBunLock(workspaceLockfileV2);
  expect(
    await settled(() =>
      validateLockfilePolicy(
        { ...lock, packages: { alias: ["app@workspace:packages/app"] } },
        ["packages/app", "packages/lib"],
        [],
      ),
    ),
  ).toThrow("Disallowed lockfile package");
});

// Kills: accepting a dot-prefixed, reserved, malformed scope, or empty parent component.
test.each([
  ".",
  "..",
  ".hidden",
  ".BIN",
  ".BuN",
  "NoDe_MoDuLeS",
  "@scope",
  "@.demo/parent",
  "a/",
  "",
])("policy rejects nested keys with parent %s", async (parent) => {
  expect(
    await settled(() =>
      validatePackages({ [`${parent}/gear`]: ["gear@1.2.3", "", {}, integrity] }),
    ),
  ).toThrow("Disallowed lockfile package");
});

// Kills: checking reserved names only on parents or only on unscoped packages.
test.each([".hidden", ".bin", ".bun", "NoDe_MoDuLeS", "@demo/node_modules", "@demo/.hidden"])(
  "policy rejects reserved or hidden leaf name %s even when it matches its key",
  async (name) => {
    expect(
      await settled(() => validatePackages({ [name]: [`${name}@1.2.3`, "", {}, integrity] })),
    ).toThrow("Disallowed lockfile package");
  },
);

// Kills: comparing only workspace-set sizes, or ignoring declaration drift.
test("lockfile and manifest member sets must match independently", async () => {
  const lock = await parseBunLock(lockfile.bytes);
  expect(
    await settled(() =>
      validateLockfilePolicy(
        lock,
        ["packages/alpha", "packages/wrong", "packages/tools/gamma"],
        [origin],
      ),
    ),
  ).toThrow("Lockfile workspace members do not match");
  expect(
    await settled(() =>
      validateDependencyInputs(
        {
          ...inputs,
          rootManifest: bytes('{"workspaces":["packages/alpha","packages/beta"]}'),
        },
        requestDigest,
        [origin],
      ),
    ),
  ).toThrow("Undeclared workspace member");
});

// Kills: checking that every lockfile member is declared without rejecting additional members.
test("the declared member set cannot be a strict superset of lockfile members", async () => {
  const path = "packages/tools/extra";
  const lock = await parseBunLock(lockfile.bytes);
  expect(
    await settled(() => validateLockfilePolicy(lock, [...memberPaths, path], [origin])),
  ).toThrow("Lockfile workspace members do not match");
  expect(
    await settled(() =>
      validateDependencyInputs(
        { ...inputs, members: [...inputs.members, { path, manifest: bytes("{}") }] },
        requestDigest,
        [origin],
      ),
    ),
  ).toThrow("Lockfile workspace members do not match");
});

// Kills: allowing prepares without a root manifest or accepting an unmatched patch map.
test("the root manifest must be present and its patch map must match the lockfile", async () => {
  expect(
    await settled(() =>
      validateDependencyInputs({ ...inputs, rootManifest: null }, requestDigest, [origin]),
    ),
  ).toThrow("Root package.json is missing");
  expect(
    await settled(() =>
      validateDependencyInputs(
        {
          ...inputs,
          rootManifest: bytes(
            new TextDecoder()
              .decode(inputs.rootManifest)
              .replace("{", '{"patchedDependencies":{"tiny-gear@1.2.3":"gear.patch"},'),
          ),
        },
        requestDigest,
        [origin],
      ),
    ),
  ).toThrow("Manifest and lockfile patch maps do not match");
});

function countValues(sources: readonly Uint8Array[]): number {
  let count = 0;
  for (const source of sources) {
    const text = new TextDecoder().decode(source).replaceAll(/,(?=\s*[\]}])/gu, "");
    JSON.parse(text, (_key, value: unknown) => {
      count += 1;
      return value;
    });
  }
  return count;
}

const caps = [
  { limits: { valueCount: 1 }, error: "Dependency inputs exceed value limit" },
  { limits: { lockfileBytes: lockfile.bytes.length - 1 }, error: "Lockfile exceeds size limit" },
  { limits: { manifestBytes: 1 }, error: "Manifest exceeds size limit" },
  { limits: { memberCount: 2 }, error: "Too many workspace members" },
];

// Kills: changing the default input limits.
test("default lockfile, manifest, member and patch caps match the prepare policy", () => {
  expect(DEFAULT_DEPENDENCY_INPUT_LIMITS).toEqual({
    lockfileBytes: 32 * 1024 * 1024,
    manifestBytes: 1024 * 1024,
    memberCount: 512,
    patternCount: 1024,
    patchCount: 1024,
    patchFileBytes: 1024 * 1024,
    patchTotalBytes: 8 * 1024 * 1024,
    valueCount: 500_000,
  });
});

const valueLimitError = "Dependency inputs exceed value limit";

// Kills: checking the count after the whole text is parsed, raising the default cap, or leaving
// any container or primitive type out of the count.
test.each(["0", "true", "false", "null", '""', "[]", "{}", '{"a":0}'])(
  "parsing stops at the value cap before it reads the rest of an array of %s",
  async (value) => {
    const source = `{"catalog":[${`${value},`.repeat(500_000)}!`;
    expect(await settled(() => parseBunLock(bytes(source)))).toThrow(valueLimitError);
  },
);

// Kills: a cap too small for a lockfile several times larger than the largest one sampled.
test("a lockfile with 50,000 packages stays within the default caps", async () => {
  const names = Array.from({ length: 50_000 }, (_, index) => `gear-${String(index)}`);
  const packages = names.map(
    (name) =>
      `"${name}": ["${name}@1.2.3", "", { "dependencies": { "gear-0": "^1.2.3", "gear-1": "^1.2.3" }, "bin": "x" }, "${integrity}"],\n`,
  );
  const source = bytes(
    `{"lockfileVersion":1,"workspaces":{"":{"name":"demo-root"}},"packages":{\n${packages.join("")}}}`,
  );
  const lock = await parseBunLock(source);
  expect(Object.keys(lock.packages)).toHaveLength(names.length);
  expect(await settled(() => validateLockfilePolicy(lock, [], [origin]))).not.toThrow();
});

// Kills: an exclusive cap, or giving the lockfile or any manifest a count of its own.
test("the value cap is shared by the lockfile, the root manifest and the member manifests", async () => {
  const total = countValues([
    lockfile.bytes,
    inputs.rootManifest,
    ...inputs.members.map(({ manifest }) => manifest),
  ]);
  const validate = (valueCount: number): Promise<unknown> =>
    validateDependencyInputs(inputs, requestDigest, [origin], { valueCount });
  expect(await validate(total)).toMatchObject({ lockfile });
  expect(await settled(() => validate(total - 1))).toThrow(valueLimitError);
});

// Kills: ignoring a configured input cap.
test.each(caps)("validation enforces the $error cap", async ({ limits, error }) => {
  expect(
    await settled(() => validateDependencyInputs(inputs, requestDigest, [origin], limits)),
  ).toThrow(error);
});

// Kills: ignoring the member manifest byte limit after validating the smaller root manifest.
test("member manifest bytes are capped independently", async () => {
  expect(
    await settled(() =>
      validateDependencyInputs(
        {
          ...inputs,
          members: [{ path: "packages/alpha", manifest: bytes(" ".repeat(512)) }],
        },
        requestDigest,
        [origin],
        { manifestBytes: 256 },
      ),
    ),
  ).toThrow("Manifest exceeds size limit");
});

// Kills: requiring one workspaces form or rejecting literal or final-star patterns.
test("member parser accepts arrays and package lists with literal and final-star patterns", () => {
  const patterns = ["packages/alpha", "packages/tools/*", "@scope/a-b.1", "*"];
  expect(parseMemberPatterns(patterns)).toEqual(patterns);
  expect(parseMemberPatterns({ packages: patterns })).toEqual(patterns);
  expect(parseMemberPatterns(undefined)).toEqual([]);
});

// Kills: returning or counting a repeated pattern again, changing the order of the others, or moving
// the default limit by one.
test("member parser keeps the first of repeated patterns and limits the distinct ones", () => {
  const distinct = Array.from({ length: 1024 }, (_, index) => `packages/m${String(index)}`);
  expect(parseMemberPatterns(distinct.flatMap((pattern) => [pattern, pattern]))).toEqual(distinct);
  expect(parseMemberPatterns([...distinct, ...distinct])).toEqual(distinct);
  expect(() => parseMemberPatterns([...distinct, "apps/*"])).toThrow("Too many workspace patterns");
});

function withPatterns(patterns: readonly string[]): DependencyInputs {
  const root = JSON.parse(new TextDecoder().decode(inputs.rootManifest)) as Record<string, unknown>;
  return { ...inputs, rootManifest: bytes(JSON.stringify({ ...root, workspaces: patterns })) };
}

// Kills: a result that depends on how often a pattern is repeated, a member matched by neither its
// own path nor its parent's final star, or ignoring a configured pattern limit.
test("repeated patterns give the result of one, up to the configured number", async () => {
  const validate = async (patterns: readonly string[], patternCount: number): Promise<unknown> => {
    const { members } = await validateDependencyInputs(
      withPatterns(patterns),
      requestDigest,
      [origin],
      {
        patternCount,
      },
    );
    return members;
  };
  const once = ["packages/*", "packages/tools/*"];
  const paths = inputs.members.map(({ path }) => path);
  const expected = (await validateDependencyInputs(inputs, requestDigest, [origin])).members;
  expect(await validate(once, 2)).toEqual(expected);
  expect(await validate([...once, ...once, ...once], 2)).toEqual(expected);
  expect(await validate([...paths, ...paths], paths.length)).toEqual(expected);
  expect(await settled(() => validate(once, 1))).toThrow("Too many workspace patterns");
  expect(await settled(() => validate(["apps/*", "apps/*"], 2))).toThrow(
    "Undeclared workspace member",
  );
});

const invalidPatterns = [
  "**",
  "!x",
  "{a,b}",
  "..",
  ".",
  "a/..",
  "/absolute",
  "a/*/b",
  "a/",
  "a//b",
  "a\\b",
  "a/b*",
  "",
];
// Kills: accepting pattern syntax outside the literal/final-star grammar.
test.each(invalidPatterns)("member parser rejects %s", (pattern) => {
  expect(() => parseMemberPatterns([pattern])).toThrow("Invalid workspace pattern");
});

// Kills: silently accepting malformed workspace objects or non-string patterns.
test.each(
  [null, { packages: null }, { packages: ["a"], extra: true }, [7]].map((workspaces) => ({
    workspaces,
  })),
)("member parser rejects malformed workspaces", ({ workspaces }) => {
  expect(() => parseMemberPatterns(workspaces)).toThrow();
});

// Kills: recursive, unsafe or nondeduplicated expansion, or losing literal members.
test("expansion uses only declared literal and direct real manifest-bearing children", () => {
  const direct = (name: string): MemberDirectory => ({
    name,
    directory: true,
    regularManifest: true,
  });
  const touched: string[] = [];
  const members = expandMembers(
    ["packages/alpha", "packages/*", "packages/tools/*", ".hidden/*", "MoD/node_Modules/*"],
    (parent) => {
      touched.push(parent);
      if (parent === "packages")
        return [
          direct("alpha"),
          direct("beta"),
          direct(".hidden"),
          direct("NoDe_MoDuLeS"),
          { ...direct("linked"), directory: false },
          { ...direct("tools"), regularManifest: false },
          direct("../elsewhere"),
        ];
      if (parent === "packages/tools") return [direct("gamma")];
      return [];
    },
  );
  expect([...members].sort()).toEqual(memberPaths);
  expect([...new Set(touched)].sort()).toEqual(["packages", "packages/tools"]);
});
