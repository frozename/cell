import { expect, test } from "bun:test";

import {
  DEFAULT_GIT_IMPORT_LIMITS,
  GIT_IN_REF,
  GitImportRefusal,
  parseGitBundle,
} from "#linux-git-bundle";

import { bundle, bytes, concat } from "./git-fixture.js";

const head = "a".repeat(40);
const head256 = "b".repeat(64);

function pack(objects: number, version = 2): Uint8Array {
  const header = new Uint8Array(12);
  header.set(bytes("PACK"));
  new DataView(header.buffer).setUint32(4, version);
  new DataView(header.buffer).setUint32(8, objects);
  return concat(header, new Uint8Array(20));
}

function reason(body: Uint8Array, oid = head, limits = DEFAULT_GIT_IMPORT_LIMITS): string {
  try {
    parseGitBundle(body, oid, limits);
  } catch (error) {
    if (error instanceof GitImportRefusal) return error.reason;
    throw error;
  }
  return "accepted";
}

// Kills: renaming the import ref, or accepting a bundle the contract does not describe.
test("the import ref is the one the contract names", () => {
  expect(GIT_IN_REF).toBe("refs/cell/git-in");
});

// Kills: returning the wrong pack offset, object count or object format for a valid header.
test("a single-ref v2 bundle parses to its pack", () => {
  const body = bundle({ lines: [`${head} ${GIT_IN_REF}`], pack: pack(3) });
  const parsed = parseGitBundle(body, head, DEFAULT_GIT_IMPORT_LIMITS);
  expect(parsed).toMatchObject({ format: "sha1", head, objects: 3 });
  expect([...parsed.pack]).toEqual([...pack(3)]);
});

// Kills: ignoring the v3 object-format capability or accepting a short sha256 oid.
test("a v3 sha256 bundle parses with its object format", () => {
  const body = bundle({
    header: "# v3 git bundle",
    lines: ["@object-format=sha256", `${head256} ${GIT_IN_REF}`],
    pack: concat(pack(2).subarray(0, 12), new Uint8Array(32)),
  });
  expect(parseGitBundle(body, head256, DEFAULT_GIT_IMPORT_LIMITS).format).toBe("sha256");
  const short = bundle({
    header: "# v3 git bundle",
    lines: ["@object-format=sha256", `${head} ${GIT_IN_REF}`],
    pack: pack(2),
  });
  expect(reason(short)).toBe("bundle-ref");
});

// Kills: dropping the prerequisite check, which would let a thin bundle reach index-pack.
test("any prerequisite line is refused", () => {
  const body = bundle({
    lines: [`-${"c".repeat(40)} base`, `${head} ${GIT_IN_REF}`],
    pack: pack(3),
  });
  expect(reason(body)).toBe("bundle-prerequisite");
});

// Kills: accepting a ref named outside the import ref spec, or a second or repeated ref.
test.each([
  ["branch", [`${head} refs/heads/main`]],
  ["prefix", [`${head} refs/cell/git-in-x`]],
  ["duplicate", [`${head} ${GIT_IN_REF}`, `${head} ${GIT_IN_REF}`]],
  ["missing", []],
  ["spaced", [`${head}  ${GIT_IN_REF}`]],
])("a %s ref is refused", (_, lines) => {
  expect(reason(bundle({ lines, pack: pack(3) }))).toBe("bundle-ref");
});

// Kills: decoding header bytes leniently, so a control or non-ASCII byte reaches a ref name.
test.each([
  ["NUL", 0x00],
  ["DEL", 0x7f],
  ["high", 0xc3],
  ["CR", 0x0d],
])("a %s byte in the header is refused", (_, byte) => {
  const line = concat(bytes(`${head} ${GIT_IN_REF}`), new Uint8Array([byte]));
  expect(reason(bundle({ lines: [line], pack: pack(3) }))).toBe("bundle-header");
});

// Kills: scanning past the header bound, or treating end of input as the blank terminator.
test("an unterminated or overlong header is refused", () => {
  expect(reason(bytes(`# v2 git bundle\n${head} ${GIT_IN_REF}\n`))).toBe("bundle-header");
  const limits = { ...DEFAULT_GIT_IMPORT_LIMITS, maxHeaderBytes: 32 };
  expect(reason(bundle({ lines: [`${head} ${GIT_IN_REF}`], pack: pack(3) }), head, limits)).toBe(
    "bundle-header",
  );
});

// Kills: accepting a capability in v2, an unknown v3 capability, or a repeated one.
test.each([
  ["# v2 git bundle", ["@object-format=sha1"]],
  ["# v3 git bundle", ["@filter=blob:none"]],
  ["# v3 git bundle", ["@object-format=sha1", "@object-format=sha1"]],
])("%s capabilities %j are refused", (header, caps) => {
  const body = bundle({ header, lines: [...caps, `${head} ${GIT_IN_REF}`], pack: pack(3) });
  expect(reason(body)).toBe("bundle-capability");
});

// Kills: skipping the pack magic, version, minimum object count or object bound.
test("the pack header is checked before any process runs", () => {
  const ref = [`${head} ${GIT_IN_REF}`];
  expect(reason(bundle({ lines: ref, pack: concat(bytes("JUNK"), pack(3).subarray(4)) }))).toBe(
    "pack-header",
  );
  expect(reason(bundle({ lines: ref, pack: pack(3, 4) }))).toBe("pack-header");
  expect(reason(bundle({ lines: ref, pack: pack(1) }))).toBe("pack-header");
  expect(reason(bundle({ lines: ref, pack: pack(3).subarray(0, 16) }))).toBe("pack-header");
  const limits = { ...DEFAULT_GIT_IMPORT_LIMITS, maxObjects: 2 };
  expect(reason(bundle({ lines: ref, pack: pack(3) }), head, limits)).toBe("oversized");
});

// Kills: checking the byte bound after parsing, or not at all.
test("a body over the byte bound is refused before parsing", () => {
  const body = bundle({ lines: [`${head} ${GIT_IN_REF}`], pack: pack(3) });
  const limits = { ...DEFAULT_GIT_IMPORT_LIMITS, maxBundleBytes: body.byteLength - 1 };
  expect(reason(body, head, limits)).toBe("oversized");
});

// Kills: importing a bundle whose single ref points somewhere other than the requested head.
test("the ref must point at the requested head", () => {
  const body = bundle({ lines: [`${head} ${GIT_IN_REF}`], pack: pack(3) });
  expect(reason(body, "d".repeat(40))).toBe("bundle-ref");
});
