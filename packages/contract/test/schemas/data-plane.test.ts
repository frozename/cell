import * as contract from "@cell/contract";
import { expect, test } from "bun:test";

const execToken = "e30." + "A".repeat(43);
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
      { ...execArgs, stdin: btoa("ghp_" + "a".repeat(24)) },
      { ...execArgs, stdin: null, argv: ["", "x"] },
      { ...execArgs, stdin: null, argv: ["x\0"] },
      { ...execArgs, stdin: null, env: { BAD: "\0" } },
      { ...execArgs, stdin: null, env: { "A-B": "x" } },
      { ...execArgs, stdin: null, env: { BAD: "ghs_" + "a".repeat(24) } },
      { ...execArgs, stdin: null, cwd: "../else" },
      { ...execArgs, stdin: null, cwd: "/root" },
      { ...execArgs, stdin: null, cwd: "other/" },
      { ...execArgs, stdin: null, execId: "bad.id" },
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
      { op: "glob", path: ".", pattern: "../*" },
    ],
  ],
  ["GcRequestSchema", "gc", {}, [{ path: "." }, { age: 0 }]],
] as const;

// Kills: loosening any verb's envelope or typed arguments, bypassing alias dispatch, or ignoring path or encoding limits.
test.each(requests)("%s validates the %s envelope and arguments", (name, verb, args, invalid) => {
  const schema = contract[name];
  const header = request(verb, args);
  const parsed: unknown = schema.parse(header);
  expect(parsed).toEqual(header);
  const parsedAnyVerb: unknown = contract.DataPlaneRequestSchema.parse(header);
  expect(parsedAnyVerb).toEqual(header);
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

const stream = { rc: 124, secs: 0.5, cpuS: 1.025, peakRssKiB: 64, timedOut: false };
const hello = {
  protocol: 3,
  contract: "v1",
  flavour: "linux-container",
  toolchains: { bun: ["1.4.3"] },
  root: "/workspace",
  verbs: ["hello", "version"],
};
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
    [{ ...metadata, size: -1 }, { ...metadata, mtime: -1 }, { ...metadata, mode: undefined }, file],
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
      { ...execArgs, argv: ["bun", "github_pat_" + "a".repeat(24)] },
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
    { reason: "secret-content" },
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
  const parsed: unknown = schema.parse(valid);
  expect(parsed).toEqual(valid);
  for (const value of invalid) {
    expect(schema.safeParse(value).success).toBe(false);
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
