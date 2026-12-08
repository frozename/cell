import * as contract from "@cell/contract";
import { expect, test } from "bun:test";

import { execToken } from "./exec-token-fixture.js";

const digest = "a".repeat(64);
const oid = "b".repeat(40);
const execArgs = {
  execId: "run_1",
  argv: ["bun", "", "test"],
  cwd: ".",
  env: { LANG: "C" },
  timeoutS: 1,
  outputMaxBytes: 1,
};
const metadata = { path: "src/main.ts", size: 10, mtime: 0, mode: 0o644 };
const file = { ...metadata, type: "file", sha256: digest };
const dir = { ...metadata, path: "src", type: "directory", size: 0 };
const link = { ...metadata, path: "src/link", type: "symlink", size: 0, link: "../root.txt" };
const bytes = 536870912;
const inline = "AAAA".repeat(349525) + "AA==";
const request = (
  verb: string,
  args: unknown,
): { verb: string; execToken: string; args: unknown } => ({ verb, execToken, args });

// Kills: using a signed integer for manifest mtime in EntryMetadataSchema.
test("manifest entries require nonnegative integer millisecond mtimes", () => {
  const schema = contract.ManifestEntrySchema;
  expect(schema.safeParse(file).success).toBe(true);
  expect(schema.safeParse({ ...file, mtime: 1710000000000 }).success).toBe(true);
  expect(schema.safeParse({ ...file, mtime: -1 }).success).toBe(false);
  expect(schema.safeParse({ ...file, mtime: 1.5 }).success).toBe(false);
});

const requests = [
  ["HelloRequestSchema", "hello", {}, [{ x: 1 }]],
  ["HelloRequestSchema", "version", {}, [{ v: 1 }]],
  ["ProbeRequestSchema", "probe", { bun: "1.4.3" }, [{ bun: "latest" }, { argv: [] }]],
  [
    "SyncPlanRequestSchema",
    "sync-plan",
    { manifest: [dir, file, link] },
    [
      {},
      { manifest: [file] },
      { manifest: [dir, file, file] },
      { manifest: [{ ...dir, path: ".GIT" }] },
      { manifest: [{ ...dir, path: "NODE_MODULES" }] },
      { manifest: [dir, { ...link, link: "../../escape" }] },
      { manifest: [dir, { ...link, link: "../.git/HEAD" }] },
    ],
  ],
  [
    "SyncApplyRequestSchema",
    "sync-apply",
    { planId: "plan-a", bytes },
    [{ bytes }, { planId: "plan-a", bytes: bytes + 1 }, { planId: "plan-a", bytes: 0.5 }],
  ],
  [
    "PrepareRequestSchema",
    "prepare",
    { lockfileDigest: digest, bun: "1.4.3", gitContext: null },
    [
      { lockfileDigest: digest, bun: "1.4.3" },
      { lockfileDigest: digest, bun: "1.4", gitContext: null },
      { lockfileDigest: digest.toUpperCase(), bun: "1.4.3", gitContext: null },
      {
        lockfileDigest: digest,
        bun: "1.4.3",
        gitContext: { head: oid, dirty: false, fetch: true },
      },
    ],
  ],
  [
    "ExecRequestSchema",
    "exec",
    { ...execArgs, stdin: null },
    [
      execArgs,
      { ...execArgs, stdin: "", tty: false },
      { ...execArgs, stdin: "a-b_" },
      { ...execArgs, stdin: inline.slice(0, -4) + "AAA=" },
      { ...execArgs, stdin: null, argv: ["", "x"] },
      { ...execArgs, stdin: null, argv: ["x\0"] },
      { ...execArgs, stdin: null, env: { "A-B": "x" } },
      { ...execArgs, stdin: null, cwd: "../else" },
      { ...execArgs, stdin: null, cwd: "/root" },
      { ...execArgs, stdin: null, cwd: "other/" },
      { ...execArgs, stdin: null, execId: "bad.id" },
      { ...execArgs, stdin: null, execId: "valid\n" },
      { ...execArgs, stdin: null, timeoutS: 0 },
      { ...execArgs, stdin: null, outputMaxBytes: 0 },
    ],
  ],
  ["ExecRequestSchema", "run", { ...execArgs, stdin: inline }, []],
  [
    "AttachRequestSchema",
    "attach",
    { ...execArgs, io: { mode: "stdio" } },
    [
      execArgs,
      { ...execArgs, io: { mode: "raw" } },
      { ...execArgs, io: { mode: "stdio", cols: 4 } },
      { ...execArgs, io: { mode: "pty", cols: 80, rows: 0 } },
      { ...execArgs, stdin: null, io: { mode: "stdio" } },
    ],
  ],
  ["AttachRequestSchema", "attach", { ...execArgs, io: { mode: "pty", cols: 80, rows: 24 } }, []],
  [
    "SignalRequestSchema",
    "signal",
    { execId: "run_1", sig: "SIGTERM" },
    [{}, { execId: "run_1", sig: "SIGQUIT" }, { execId: "", sig: "SIGKILL" }],
  ],
  [
    "GitInRequestSchema",
    "git-in",
    { head: oid, bytes },
    [{ head: oid }, { head: "c".repeat(41), bytes }, { head: oid, bytes: bytes + 1 }],
  ],
  ["SyncOutRequestSchema", "sync-out", { since: digest }, [{}, { since: oid, head: oid }]],
  [
    "FsRequestSchema",
    "fs",
    { op: "read", path: "file.txt" },
    [
      { op: "read" },
      { op: "read", path: "." },
      { op: "read", path: "./file.txt" },
      { op: "read", path: "src//file.txt" },
      { op: "read", path: "bad\\file" },
      { op: "read", path: "bad\0file" },
      { op: "copy", path: "src" },
    ],
  ],
  ["FsRequestSchema", "fs", { op: "stat", path: "src" }, []],
  ["FsRequestSchema", "fs", { op: "list", path: "." }, []],
  [
    "FsRequestSchema",
    "fs",
    { op: "write", path: "file.txt", data: "YQ==", mode: 0o777 },
    [
      { op: "write", path: "file.txt" },
      { op: "write", path: "file.txt", data: "YQ" },
      { op: "write", path: "file.txt", data: "YQ==", mode: 0o1000 },
      { op: "write", path: "src/.git/config", data: "" },
    ],
  ],
  [
    "FsRequestSchema",
    "fs",
    { op: "glob", path: ".", pattern: "**/*.ts" },
    [
      { op: "glob", path: "." },
      { op: "glob", path: ".", pattern: "ab**/c" },
      { op: "glob", path: "../outside", pattern: "**" },
      { op: "glob", path: ".", pattern: "***" },
    ],
  ],
  ["GcRequestSchema", "gc", {}, [{ path: "." }, { age: 0 }]],
] as const;

// Kills: loosening any verb's envelope or typed arguments, bypassing alias dispatch, or ignoring path or encoding limits.
test.each(requests)("%s validates the %s envelope and arguments", (name, verb, args, invalid) => {
  const schema = contract[name];
  const header = request(verb, args);
  const parsed: unknown = schema.safeParse(header);
  const parsedAnyVerb: unknown = contract.DataPlaneRequestSchema.safeParse(header);
  expect(parsed).toEqual({ success: true, data: header });
  expect(parsedAnyVerb).toEqual({ success: true, data: header });
  for (const value of [
    { ...header, args: undefined },
    { ...header, extra: true },
    { ...header, verb: "other" },
  ]) {
    expect(schema.safeParse(value).success).toBe(false);
    expect(contract.DataPlaneRequestSchema.safeParse(value).success).toBe(false);
  }
  for (const value of invalid) {
    const candidate = request(verb, value);
    expect(schema.safeParse(candidate).success).toBe(false);
    expect(contract.DataPlaneRequestSchema.safeParse(candidate).success).toBe(false);
  }
});

// Kills: imposing a length cap on a valid exec ID.
test("command wire fields accept long exec IDs", () => {
  const value = request("exec", {
    ...execArgs,
    execId: "R_1-".repeat(40),
    stdin: btoa("input"),
  });
  const parsed: unknown = contract.ExecRequestSchema.safeParse(value);
  expect(parsed).toEqual({ success: true, data: value });
});

const deniedComponents = [
  ".EnV",
  ".eNv.test",
  ".PEM",
  "key.PeM",
  "ID_",
  "iD_test",
  ".NPMRC",
  "CREDENTIALS",
  "Credentials-cache",
  ".NeTrC",
];

// Kills: dropping a deny-list pattern, requiring case-sensitive matching, or checking only the final component of sync paths.
test.each(deniedComponents)("sync-plan rejects the denied path component %s", (component) => {
  const deniedDir = { ...dir, path: component };
  const deniedFile = { ...file, path: `${component}/main.ts` };
  for (const manifest of [
    [deniedDir],
    [deniedDir, deniedFile],
    [dir, { ...file, path: `src/${component}` }],
  ]) {
    expect(
      contract.SyncPlanRequestSchema.safeParse(request("sync-plan", { manifest })).success,
    ).toBe(false);
  }
  for (const path of [`${component}/main.ts`, `src/${component}`]) {
    const plan = { planId: "p", need: [], remove: [] };
    expect(contract.SyncPlanResponseSchema.safeParse({ ...plan, need: [path] }).success).toBe(
      false,
    );
    expect(contract.SyncPlanResponseSchema.safeParse({ ...plan, remove: [path] }).success).toBe(
      false,
    );
  }
});

// Kills: checking only the normalized symlink destination or overlooking denied or managed target components.
test("sync-plan rejects symlinks that traverse denied or managed components", () => {
  for (const target of ["../private/cert.PEM", "../.EnV/../safe.txt", "../.GIT/../safe.txt"]) {
    const header = request("sync-plan", { manifest: [dir, { ...link, link: target }] });
    expect(contract.SyncPlanRequestSchema.safeParse(header).success).toBe(false);
  }
});

// Kills: drop cycle detection for self-links and multi-entry cycles.
test.each([
  ["a self-link", [{ ...link, link: "../src/link" }]],
  [
    "a two-entry cycle",
    [
      { ...link, path: "src/a", link: "b" },
      { ...link, path: "src/b", link: "a" },
    ],
  ],
] as const)("sync-plan rejects %s", (_name, links) => {
  const header = request("sync-plan", { manifest: [dir, ...links] });
  expect(contract.SyncPlanRequestSchema.safeParse(header).success).toBe(false);
});

// Kills: collapsing dot-dot components before dereferencing a symlink in the path prefix.
test("sync-plan rejects a target that escapes only after expanding a symlink", () => {
  const manifest = [
    dir,
    { ...link, path: "src/a", link: "../b" },
    { ...link, link: "a/../../escape" },
  ];
  expect(contract.SyncPlanRequestSchema.safeParse(request("sync-plan", { manifest })).success).toBe(
    false,
  );
});

// Kills: rejecting safe multi-hop chains or checking lexical depth before following a symlink.
test("sync-plan accepts a confined multi-hop target", () => {
  const manifest = [
    { ...link, link: "a/../../../root.txt" },
    { ...link, path: "src/a", link: "b" },
    { ...link, path: "src/b", link: "deep/nested" },
    { ...dir, path: "src/deep" },
    { ...dir, path: "src/deep/nested" },
    { ...file, path: "root.txt" },
    dir,
  ];
  expect(contract.SyncPlanRequestSchema.safeParse(request("sync-plan", { manifest })).success).toBe(
    true,
  );
});

// Kills: reintroduce a hop cap for confined, acyclic symlink chains.
test("sync-plan accepts a confined 42-hop symlink chain", () => {
  const chain = Array.from({ length: 42 }, (_, i) => ({
    ...link,
    path: `src/hop-${String(i)}`,
    link: i === 41 ? "main.ts" : `hop-${String(i + 1)}`,
  }));
  const manifest = [dir, file, ...chain];
  expect(contract.SyncPlanRequestSchema.safeParse(request("sync-plan", { manifest })).success).toBe(
    true,
  );
});

// Kills: treating a link revisited after its target resolves as a cycle.
test("sync-plan accepts revisiting a resolved symlink within a target", () => {
  const manifest = [
    dir,
    { ...dir, path: "src/deep" },
    { ...file, path: "src/deep/main.ts" },
    { ...link, link: "a/../a/main.ts" },
    { ...link, path: "src/a", link: "deep" },
  ];
  expect(contract.SyncPlanRequestSchema.safeParse(request("sync-plan", { manifest })).success).toBe(
    true,
  );
});

// Kills: bypassing deny-list checks at either fs read or fs write.
test("fs reads and writes reject denied components anywhere in the path", () => {
  for (const path of ["dir/.NetRC", "dir/ID_demo/safe.txt"]) {
    expect(contract.FsRequestSchema.safeParse(request("fs", { op: "read", path })).success).toBe(
      false,
    );
    expect(
      contract.FsRequestSchema.safeParse(request("fs", { op: "write", path, data: "" })).success,
    ).toBe(false);
  }
});

const deniedFsPath = "dir/.EnV";

// Kills: bypassing the path deny-list for stat, list or the glob base directory.
test.each([
  { op: "stat", path: deniedFsPath },
  { op: "list", path: deniedFsPath },
  { op: "glob", path: deniedFsPath, pattern: "**" },
])("fs $op rejects a denied request path", (args) => {
  expect(contract.FsRequestSchema.safeParse(request("fs", args)).success).toBe(false);
});

// Kills: skipping denied literal glob components or treating wildcard components as literal paths.
test("fs glob rejects a denied literal component, including before later wildcards", () => {
  for (const pattern of [deniedFsPath, `**/${deniedFsPath}/*`]) {
    const header = request("fs", { op: "glob", path: ".", pattern });
    expect(contract.FsRequestSchema.safeParse(header).success).toBe(false);
  }
  const header = request("fs", { op: "glob", path: ".", pattern: "dir/id_?" });
  expect(contract.FsRequestSchema.safeParse(header).success).toBe(true);
});

// Kills: letting denied paths through a stat, list or glob result.
test.each([
  { op: "stat", entry: { ...file, path: deniedFsPath } },
  { op: "list", paths: [deniedFsPath, "dir/README"] },
  { op: "glob", paths: [deniedFsPath] },
])("fs $op rejects a denied result path", (result) => {
  expect(contract.FsResponseSchema.safeParse(result).success).toBe(false);
});

// Kills: widening exact-name or anchored wildcard matches, or using Unicode instead of ASCII case folding.
test("the path deny-list accepts names that only resemble its patterns", () => {
  for (const component of [
    "a.env",
    "key.pem.txt",
    "key_id_",
    ".npmrc-backup",
    "mycredentials",
    ".netrc.txt",
    "credentialſ",
  ]) {
    const path = `src/${component}`;
    const header = request("sync-plan", { manifest: [dir, { ...file, path }] });
    expect(contract.SyncPlanRequestSchema.safeParse(header).success).toBe(true);
    expect(contract.FsRequestSchema.safeParse(request("fs", { op: "read", path })).success).toBe(
      true,
    );
  }
});

const credentialPrefixes = ["ll_agt_", "ghp_", "gho_", "sk-"];

// Kills: omitting a documented credential prefix, scanning encoded text instead of raw bytes, or skipping either fs payload.
test.each(credentialPrefixes)(
  "fs read and write scan decoded binary content for %s credentials",
  (prefix) => {
    const body = prefix === "sk-" ? "a_0-".repeat(5) : "a_0Z".repeat(5);
    const value = prefix + body;
    for (const content of [value, `\xFF${value}\0`, `=${value}x`]) {
      const data = btoa(content);
      const header = request("fs", { op: "write", path: "note.txt", data });
      expect(contract.FsRequestSchema.safeParse(header).success).toBe(false);
      expect(contract.FsResponseSchema.safeParse({ op: "read", data }).success).toBe(false);
    }
  },
);

// Kills: removing part of the ASCII left boundary, ignoring case, lowering the body minimum, or allowing hyphens in the underscore-prefixed bodies.
test.each(credentialPrefixes)(
  "fs scanning preserves the exact case, boundary and minimum for %s",
  (prefix) => {
    const body = "a".repeat(20);
    const value = prefix + body;
    const safe = [
      ...["x", "1", "_", "-"].map((left) => left + value),
      prefix.toUpperCase() + body,
      prefix + body.slice(1),
      ...(prefix === "sk-" ? [] : [prefix + "a-".repeat(10)]),
    ];
    for (const content of safe) {
      const data = btoa(content);
      const header = request("fs", { op: "write", path: "note.txt", data });
      expect(contract.FsRequestSchema.safeParse(header).success).toBe(true);
      expect(contract.FsResponseSchema.safeParse({ op: "read", data }).success).toBe(true);
    }
  },
);

// Kills: accepting nonzero pad bits in the one- or two-padding-character forms of inline base64.
test.each([
  ["YQ==", "YR=="],
  ["YWI=", "YWJ="],
] as const)("%s is canonical but %s is not", (valid, invalid) => {
  for (const [data, expected] of [
    [valid, true],
    [invalid, false],
  ] as const) {
    const execHeader = request("exec", { ...execArgs, stdin: data });
    const writeHeader = request("fs", { op: "write", path: "note.txt", data });
    expect(contract.ExecRequestSchema.safeParse(execHeader).success).toBe(expected);
    expect(contract.FsRequestSchema.safeParse(writeHeader).success).toBe(expected);
    expect(contract.FsResponseSchema.safeParse({ op: "read", data }).success).toBe(expected);
  }
});

// Kills: treating a glob pattern as a workspace path, or rejecting literal non-metacharacters.
test("glob patterns are matched relative to the separately validated directory base", () => {
  for (const pattern of ["./**/[ab]?.ts", "../*", "dir\\name/**"]) {
    const value = request("fs", { op: "glob", path: ".", pattern });
    const parsed: unknown = contract.FsRequestSchema.safeParse(value);
    expect(parsed).toEqual({ success: true, data: value });
  }
});

const stream = { rc: 124, secs: 0.5, cpuS: 1.025, peakRssKiB: 64, timedOut: false };
const hello = {
  protocol: 3,
  contract: "v1",
  flavour: "linux-container",
  toolchains: { bun: ["1.4.3"] },
  root: "/workspace//./",
  verbs: ["hello", "version"],
};

// Kills: allowing NUL or unpaired surrogates in an absolute root, or requiring normalized path components.
test("hello roots are well-formed absolute paths without requiring normalization", () => {
  const schema = contract.HelloResponseSchema;
  expect(schema.safeParse({ ...hello, root: "/workspace//./😀" }).success).toBe(true);
  for (const root of ["/work\0space", "/work\uD800space", "/work\uDFFFspace"]) {
    expect(schema.safeParse({ ...hello, root }).success).toBe(false);
  }
});

const responses = [
  ["DataPlaneVerbSchema", "version", [undefined, "acquire", { verb: "version" }]],
  [
    "HelloResponseSchema",
    hello,
    [
      { ...hello, root: undefined },
      { ...hello, extra: 1 },
      { ...hello, protocol: 2 },
      { ...hello, contract: "v2" },
      { ...hello, root: "workspace" },
      { ...hello, verbs: ["hello", "hello"] },
      { ...hello, verbs: ["sandbox.acquire"] },
    ],
  ],
  [
    "ProbeResponseSchema",
    { flavour: "linux-container", toolchains: { bun: [] } },
    [
      { flavour: "linux-container" },
      { flavour: "linux-container", toolchains: { bun: [] }, root: "/" },
      { flavour: "linux", toolchains: { bun: [] } },
    ],
  ],
  [
    "EntryMetadataSchema",
    metadata,
    [
      { ...metadata, size: -1 },
      { ...metadata, mtime: 0.5 },
      { ...metadata, mode: undefined },
      file,
    ],
  ],
  [
    "ManifestEntrySchema",
    file,
    [
      { ...file, sha256: undefined },
      { ...file, type: "fifo" },
      { ...file, sha256: digest.toUpperCase() },
      { ...file, link: "other" },
      { ...file, mode: 0o1000 },
      { ...dir, size: 1 },
      { ...dir, sha256: digest },
      { ...link, link: "/absolute" },
    ],
  ],
  ["ManifestEntrySchema", dir, []],
  ["ManifestEntrySchema", link, []],
  [
    "SyncPlanResponseSchema",
    { planId: "plan-a", need: ["z", "é", "\uE000", "😀"], remove: ["old"] },
    [
      { planId: "plan-a", need: [] },
      { planId: "plan-a", need: [], remove: [], bytes: 0 },
      { planId: "plan-a", need: ["😀", "\uE000"], remove: [] },
    ],
  ],
  [
    "SyncApplyResponseSchema",
    { applied: 0, bytes: 0 },
    [{ applied: 0 }, { applied: 0, bytes: 0, removed: 0 }, { applied: -1, bytes }],
  ],
  ["GitOidSchema", oid, [undefined, oid.toUpperCase(), oid + "0", { head: oid }]],
  [
    "PrepareResponseSchema",
    { cacheKey: "cache-a", hit: true, secs: 0.25 },
    [
      { cacheKey: "cache-a", hit: true },
      { cacheKey: "cache-a", hit: "yes", secs: 0 },
      { cacheKey: "cache-a", hit: true, secs: 0, bun: "1.4.3" },
    ],
  ],
  [
    "ExecArgsSchema",
    execArgs,
    [
      { ...execArgs, execId: undefined },
      { ...execArgs, stdin: null },
      { ...execArgs, argv: [] },
    ],
  ],
  [
    "StreamResultSchema",
    stream,
    [
      { ...stream, cpuS: undefined },
      { ...stream, extra: true },
      { ...stream, timedOut: "yes" },
      { ...stream, rc: 256 },
      { ...stream, peakRssKiB: -1 },
      { ...stream, rc: 0, timedOut: true },
    ],
  ],
  [
    "SignalResponseSchema",
    { signalled: false },
    [{}, { signalled: "no" }, { signalled: true, rc: 130 }],
  ],
  ["GitInResponseSchema", { head: oid }, [{}, { head: oid, bytes }, { head: "zz" }]],
  [
    "WriteBackRefusalSchema",
    { reason: "secret-content", path: "ghp_" + "a".repeat(24) },
    [{ path: "src" }, { reason: "reject" }, { reason: "unsafe-entry", extra: true }],
  ],
  [
    "SyncOutResponseSchema",
    { format: "git-bundle", base: oid, head: oid, bytes },
    [
      { format: "git-bundle", base: oid, bytes },
      { format: "tar", base: oid, bytes },
      { format: "git-bundle", base: oid, head: oid, bytes: bytes + 1 },
    ],
  ],
  [
    "SyncOutResponseSchema",
    { format: "git-patch", base: oid, bytes },
    [{ format: "git-patch", base: oid, head: oid, bytes }],
  ],
  [
    "SyncOutResponseSchema",
    { format: "none", base: oid, bytes: 0 },
    [{ format: "none", base: oid, bytes: 1 }],
  ],
  [
    "SyncOutResponseSchema",
    { format: "refused", base: oid, bytes: 0, refused: [{ reason: "denied-path", path: "src" }] },
    [
      { format: "refused", base: oid, bytes: 0, refused: [] },
      {
        format: "refused",
        base: oid,
        bytes: 0,
        refused: [{ reason: "denied-path", path: "../outside" }],
      },
    ],
  ],
  [
    "FsResponseSchema",
    { op: "read", data: inline },
    [{ op: "read" }, { op: "read", data: "", bytes: 0 }, { op: "read", data: "YQ==" + inline }],
  ],
  ["FsResponseSchema", { op: "write", bytes: 1048576 }, [{ op: "write", bytes: 1048577 }]],
  [
    "FsResponseSchema",
    { op: "stat", entry: file },
    [{ op: "stat", entry: { ...file, type: "fifo" } }],
  ],
  [
    "FsResponseSchema",
    { op: "list", paths: ["a", "b"] },
    [
      { op: "copy", paths: [] },
      { op: "list", paths: ["b", "a"] },
    ],
  ],
  ["FsResponseSchema", { op: "glob", paths: [] }, []],
  [
    "GcResponseSchema",
    { removed: 0, bytes: 0, inodes: 0 },
    [
      { removed: 0, bytes: 0 },
      { removed: 0, bytes: 0, inodes: 0, scope: "node" },
      { removed: 0, bytes: 0, inodes: -1 },
    ],
  ],
] as const;

// Kills: widening response discriminants or weakening required keys, canonical encodings, or numeric payload bounds.
test.each(responses)("%s validates its response or nested wire shape", (name, valid, invalid) => {
  const schema = contract[name];
  const parsed: unknown = schema.safeParse(valid);
  expect(parsed).toEqual({ success: true, data: valid });
  for (const value of invalid) {
    expect(schema.safeParse(value).success).toBe(false);
  }
});

// Kills: dropping any allowed verb, signal or write-back refusal reason.
test("data-plane enums accept every documented value", () => {
  for (const verb of [
    "hello",
    "version",
    "probe",
    "sync-plan",
    "sync-apply",
    "prepare",
    "exec",
    "run",
    "signal",
    "git-in",
    "sync-out",
    "fs",
    "attach",
    "gc",
  ]) {
    expect(contract.DataPlaneVerbSchema.safeParse(verb).success).toBe(true);
  }
  for (const sig of ["SIGINT", "SIGTERM", "SIGKILL"]) {
    const value = request("signal", { execId: "run_1", sig });
    expect(contract.SignalRequestSchema.safeParse(value).success).toBe(true);
  }
  for (const reason of ["denied-path", "unsafe-entry", "secret-content"]) {
    expect(contract.WriteBackRefusalSchema.safeParse({ reason }).success).toBe(true);
  }
});

// Kills: applying per-verb argument or token checks before authentication, or silently dropping unknown header keys.
test("the outer header check does not authenticate or validate the verb arguments", () => {
  const header = { verb: "exec", execToken: "unverified", args: 123 };
  const parsed: unknown = contract.RequestHeaderSchema.parse(header);
  expect(parsed).toEqual(header);
  for (const invalid of [
    { ...header, args: undefined },
    { ...header, verb: "other" },
    { ...header, extra: true },
  ]) {
    expect(contract.RequestHeaderSchema.safeParse(invalid).success).toBe(false);
  }
});
