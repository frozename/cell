import {
  DEFAULT_DEPENDENCY_INPUT_LIMITS,
  expandMembers,
  type MemberDirectory,
  parseBunLock,
  parseMemberPatterns,
  selectLockfile,
  validateDependencyInputs,
  validateLockfilePolicy,
} from "@cell/executor";
import { expect, test } from "bun:test";

import { bytes, digest, inputs, integrity, lockfile, memberPaths, origin } from "./fixture.js";

const binary = bytes("synthetic binary");
const both = { text: lockfile.bytes, binary };
const requestDigest = digest(lockfile.bytes);

// Kills: choosing bun.lockb ahead of bun.lock, or falling back after a text digest mismatch.
test("text lockfile wins even when the binary digest matches", () => {
  expect(selectLockfile(both, requestDigest)).toEqual(lockfile);
  expect(() => selectLockfile(both, digest(binary))).toThrow("Lockfile digest does not match");
});

// Kills: accepting binary lockfiles, or checking binary policy before the digest.
test("the binary fallback is digest-checked before policy refusal", () => {
  expect(() => selectLockfile({ binary }, digest(binary))).toThrow("binary lockfile unsupported");
  expect(() => selectLockfile({ binary }, requestDigest)).toThrow("Lockfile digest does not match");
});

// Kills: treating the missing-lockfile case like a valid empty lockfile.
test("a missing lockfile is refused before the digest check", () => {
  expect(() => selectLockfile({}, requestDigest)).toThrow("Lockfile is missing");
});

// Kills: stripping commas inside strings or failing to accept valid trailing commas.
test("Bun trailing commas are allowed only in arrays and objects, not modified inside strings", () => {
  expect(parseBunLock(lockfile.bytes)).toMatchObject({ lockfileVersion: 1, configVersion: 1 });
  expect(
    parseBunLock(
      bytes(
        String.raw`{"lockfileVersion":1,"workspaces":{},"packages":{},"catalog":{"example":"// ,] \" ,}"},}`,
      ),
    ),
  ).toMatchObject({
    catalog: { example: '// ,] " ,}' },
  });
});

const malformed = [
  '{"lockfileVersion":2,"workspaces":{},"packages":{}}',
  '{"lockfileVersion":"1","workspaces":{},"packages":{}}',
  '{"lockfileVersion":1,/* comment */"workspaces":{},"packages":{}}',
  '{"lockfileVersion":1,\n// comment\n"workspaces":{},"packages":{}}',
  '{"lockfileVersion":1,"workspaces":{},"packages":{},"patchedDependencies":{}}',
  '{"lockfileVersion":1,"workspaces":{},"packages":{},"unknown":0}',
  '{"lockfileVersion":1,"workspaces":{,},"packages":{}}',
  '{"lockfileVersion":1,"workspaces":{},"packages":{"bad":[,]}}',
  '{"lockfileVersion":1,"workspaces":{},"packages":{"bad":[1,,]}}',
  '{"lockfileVersion":1,"workspaces":[],"packages":{}}',
  '{"lockfileVersion":1,"workspaces":{},"packages":[]}',
];

// Kills: widening the Bun lockfile dialect or accepting an unknown top-level key or shape.
test.each(malformed)("Bun parser rejects %s", (source) => {
  expect(() => parseBunLock(bytes(source))).toThrow();
});

const lockHeader = '"lockfileVersion":1,"workspaces":{},"packages":{}';

const duplicateKeys = [
  ["packages", `{${lockHeader},"packages":{}}`],
  ["workspaces", `{${lockHeader},"workspaces":{}}`],
  ["lockfileVersion", `{"lockfileVersion":2,${lockHeader}}`],
  ["escaped packages", String.raw`{${lockHeader},"pack\u0061ges":{}}`],
  ["nested gear", `{${lockHeader},"catalog":[{"gear":"1","gear":"2"}]}`],
] as const;

// Kills: accepting a duplicate decoded key at the root or inside a container.
test.each(duplicateKeys)("Bun parser rejects the duplicate %s key", (_label, source) => {
  expect(() => parseBunLock(bytes(source))).toThrow("Invalid Bun lockfile");
});

function nestedLock(depth: number): Uint8Array {
  const arrays = depth - 1;
  return bytes(`{${lockHeader},"catalog":${"[".repeat(arrays)}null${"]".repeat(arrays)}}`);
}

// Kills: allowing more than 64 nested containers or rejecting the permitted boundary.
test("Bun parser caps container depth at 64 including the root", () => {
  expect(parseBunLock(nestedLock(64)).lockfileVersion).toBe(1);
  expect(() => parseBunLock(nestedLock(65))).toThrow("Invalid Bun lockfile");
});

// Kills: accepting prototype-related keys into ordinary objects.
test.each(["__proto__", "constructor", "prototype"])(
  "Bun parser rejects nested prototype key %s",
  (key) => {
    expect(() => parseBunLock(bytes(`{${lockHeader},"catalog":{"${key}":{}}}`))).toThrow(
      "Invalid Bun lockfile",
    );
  },
);

// Kills: implementing an incomplete JSON value grammar or leaving escapes undecoded.
test("Bun parser decodes JSON escapes and preserves all JSON value types", () => {
  const source = String.raw`{${lockHeader},"catalog":{"g\u0065ar":["\uD83D\uDE80\t\n\r\b\f\"\\\/",-1.25e+2,true,false,null,],},}`;
  expect(parseBunLock(bytes(source))).toMatchObject({
    catalog: { gear: ['🚀\t\n\r\b\f"\\/', -125, true, false, null] },
  });
});

// Kills: accepting partial tokens, invalid escapes or extra input after a valid object.
test.each(["01", "-.1", "1.", "1e+", "truefalse", String.raw`"\x00"`, '"" ""'])(
  "Bun parser rejects malformed JSON value %s",
  (value) => {
    expect(() => parseBunLock(bytes(`{${lockHeader},"catalog":${value}}`))).toThrow(
      "Invalid Bun lockfile",
    );
  },
);

// Kills: parsing a valid initial object while ignoring a trailing token.
test("Bun parser rejects a second root value", () => {
  expect(() => parseBunLock(bytes(`{${lockHeader}}{}`))).toThrow("Invalid Bun lockfile");
});

// Kills: replacing malformed UTF-8 instead of rejecting it.
test("the parser rejects malformed UTF-8 inside an otherwise valid string", () => {
  const invalid = Uint8Array.from(
    bytes('{"lockfileVersion":1,"workspaces":{},"packages":{},"catalog":"x"}'),
  );
  invalid[invalid.length - 3] = 255;
  expect(() => parseBunLock(invalid)).toThrow("Invalid Bun lockfile");
});

// Kills: refusing valid workspace tuples, configured URLs, empty registries or SemVer prereleases.
test("policy accepts a synthetic root and three workspaces, including a nested glob member", () => {
  const validated = validateDependencyInputs(inputs, requestDigest, [origin]);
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
  ["gear@1.2.3", "https://other.example.org", {}, integrity],
  ["gear@1.2.3", "https://registry.example.org:8443", {}, integrity],
  ["gear@1.2.3", "https://registry.example.org.evil.example.org", {}, integrity],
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
  ({ tuple }) => {
    const lock = parseBunLock(lockfile.bytes);
    expect(() => {
      validateLockfilePolicy(
        { ...lock, packages: { ...lock.packages, gear: tuple } },
        memberPaths,
        [origin],
      );
    }).toThrow("Disallowed lockfile package");
  },
);

// Kills: accepting dot or dot-dot package path components.
test.each([".", "..", "@../..", "@scope/..", "@../name", "@scope/."])(
  "policy rejects the package name %s",
  (name) => {
    const lock = parseBunLock(lockfile.bytes);
    expect(() => {
      validateLockfilePolicy(
        { ...lock, packages: { gear: [`${name}@1.2.3`, "", {}, integrity] } },
        memberPaths,
        [origin],
      );
    }).toThrow("Disallowed lockfile package");
  },
);

// Kills: rejecting dots inside a valid package component.
test("policy accepts dots inside a package name", () => {
  const lock = parseBunLock(lockfile.bytes);
  expect(() => {
    validateLockfilePolicy(
      { ...lock, packages: { gear: ["@demo/tiny..gear@1.2.3", "", {}, integrity] } },
      memberPaths,
      [origin],
    );
  }).not.toThrow();
});

// Kills: comparing only workspace-set sizes, or ignoring declaration drift.
test("lockfile and manifest member sets must match independently", () => {
  const lock = parseBunLock(lockfile.bytes);
  expect(() => {
    validateLockfilePolicy(
      lock,
      ["packages/alpha", "packages/wrong", "packages/tools/gamma"],
      [origin],
    );
  }).toThrow("Lockfile workspace members do not match");
  expect(() =>
    validateDependencyInputs(
      {
        ...inputs,
        rootManifest: bytes('{"workspaces":["packages/alpha","packages/beta"]}'),
      },
      requestDigest,
      [origin],
    ),
  ).toThrow("Undeclared workspace member");
});

// Kills: checking that every lockfile member is declared without rejecting additional members.
test("the declared member set cannot be a strict superset of lockfile members", () => {
  const path = "packages/tools/extra";
  const lock = parseBunLock(lockfile.bytes);
  expect(() => {
    validateLockfilePolicy(lock, [...memberPaths, path], [origin]);
  }).toThrow("Lockfile workspace members do not match");
  expect(() =>
    validateDependencyInputs(
      { ...inputs, members: [...inputs.members, { path, manifest: bytes("{}") }] },
      requestDigest,
      [origin],
    ),
  ).toThrow("Lockfile workspace members do not match");
});

// Kills: allowing prepares without a root manifest or silently accepting patchedDependencies.
test("the root manifest must be present and must not declare patches", () => {
  expect(() =>
    validateDependencyInputs({ ...inputs, rootManifest: null }, requestDigest, [origin]),
  ).toThrow("Root package.json is missing");
  expect(() =>
    validateDependencyInputs(
      { ...inputs, rootManifest: bytes('{"patchedDependencies":{}}') },
      requestDigest,
      [origin],
    ),
  ).toThrow("Patched dependencies are unsupported");
});

const caps = [
  { limits: { lockfileBytes: lockfile.bytes.length - 1 }, error: "Lockfile exceeds size limit" },
  { limits: { manifestBytes: 1 }, error: "Manifest exceeds size limit" },
  { limits: { memberCount: 2 }, error: "Too many workspace members" },
];

// Kills: changing the default input limits.
test("default lockfile, manifest and member caps match the prepare policy", () => {
  expect(DEFAULT_DEPENDENCY_INPUT_LIMITS).toEqual({
    lockfileBytes: 32 * 1024 * 1024,
    manifestBytes: 1024 * 1024,
    memberCount: 512,
  });
});

// Kills: ignoring a configured input cap.
test.each(caps)("validation enforces the $error cap", ({ limits, error }) => {
  expect(() => validateDependencyInputs(inputs, requestDigest, [origin], limits)).toThrow(error);
});

// Kills: ignoring the member manifest byte limit after validating the smaller root manifest.
test("member manifest bytes are capped independently", () => {
  expect(() =>
    validateDependencyInputs(
      {
        ...inputs,
        members: [{ path: "packages/alpha", manifest: bytes(" ".repeat(512)) }],
      },
      requestDigest,
      [origin],
      { manifestBytes: 256 },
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
