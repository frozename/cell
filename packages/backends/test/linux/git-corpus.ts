import {
  bundle,
  bytes,
  capsFor,
  concat,
  crafted,
  type FixtureRepo,
  type Format,
  headerFor,
  type RawEntry,
} from "./git-fixture.js";

export interface CorpusCase {
  readonly name: string;
  readonly head: string;
  readonly body: Uint8Array;
  readonly limits?: {
    readonly maxBundleBytes?: number;
    readonly maxObjects?: number;
    readonly maxEntries?: number;
    readonly maxBlobBytes?: number;
    readonly maxExpandedBytes?: number;
  };
  /** The refusal reason when only one layer can refuse the case; any refusal otherwise. */
  readonly reason?: string;
  /** Writes the root tree's entries in the given order rather than Git's. */
  readonly unsorted?: true;
}

export interface RoundTrip {
  readonly head: string;
  readonly body: Uint8Array;
  readonly expected: readonly ExpectedEntry[];
}

export type ExpectedEntry =
  | { readonly path: string; readonly type: "directory" }
  | {
      readonly path: string;
      readonly type: "file";
      readonly mode: number;
      readonly data: Uint8Array;
    }
  | { readonly path: string; readonly type: "symlink"; readonly link: string };

const FILE = "100644";
const DIR = "40000";
const LINK = "120000";

async function nested(
  repo: FixtureRepo,
  outer: string,
  inner: string,
  blob: string,
): Promise<RawEntry> {
  const tree = await repo.tree([{ mode: FILE, name: inner, oid: blob }]);
  return { mode: DIR, name: outer, oid: tree };
}

interface HeaderInput {
  readonly format: Format;
  readonly head: string;
  readonly pack: Uint8Array;
  readonly ref: string;
  readonly header: string;
  readonly caps: readonly string[];
}

function refused(name: string, head: string, body: Uint8Array, reason: string): CorpusCase {
  return { name, head, body, reason };
}

function framingCases({ format, head, pack, ref, header, caps }: HeaderInput): CorpusCase[] {
  const lines = (...rest: readonly string[]): Uint8Array =>
    bundle({ header, lines: [...caps, ...rest], pack });
  const unterminated = `${header}\n${caps.map((cap) => cap + "\n").join("")}${ref}\n`;
  return [
    refused("empty body", head, new Uint8Array(), "bundle-header"),
    refused(
      "unknown signature",
      head,
      bundle({ header: "# v4 git bundle", lines: [ref], pack }),
      "bundle-header",
    ),
    refused("signature only", head, bytes(header + "\n"), "bundle-header"),
    refused("unterminated header", head, bytes(unterminated), "bundle-header"),
    refused("overlong header", head, lines(ref, "x".repeat(70_000)), "bundle-header"),
    refused("CRLF header", head, bytes(`${header}\r\n${ref}\r\n\r\n`), "bundle-header"),
    refused(
      "v2 capability",
      head,
      bundle({ lines: ["@object-format=sha1", ref], pack }),
      "bundle-capability",
    ),
    refused(
      "filter capability",
      head,
      bundle({ header: "# v3 git bundle", lines: [...caps, "@filter=blob:none", ref], pack }),
      "bundle-capability",
    ),
    refused(
      "duplicate capability",
      head,
      bundle({
        header: "# v3 git bundle",
        lines: [`@object-format=${format}`, `@object-format=${format}`, ref],
        pack,
      }),
      "bundle-capability",
    ),
    refused("no ref", head, lines(), "bundle-ref"),
    refused("duplicate ref", head, lines(ref, ref), "bundle-ref"),
  ];
}

function refCases({ format, head, pack, caps, header }: HeaderInput, other: string): CorpusCase[] {
  const named = (ref: string): Uint8Array => crafted(format, head, pack, ref);
  const nonUtf8 = concat(bytes(`${head} refs/cell/`), new Uint8Array([0xff, 0xfe]));
  return [
    refused(
      "second ref",
      head,
      bundle({
        header,
        lines: [...caps, `${head} refs/cell/git-in`, `${other} refs/heads/main`],
        pack,
      }),
      "bundle-ref",
    ),
    refused("branch ref", head, named("refs/heads/main"), "bundle-ref"),
    refused("HEAD ref", head, named("HEAD"), "bundle-ref"),
    refused("ref below the import ref", head, named("refs/cell/git-in/../x"), "bundle-ref"),
    refused("control byte in ref", head, named("refs/cell/git-in\u0001"), "bundle-header"),
    refused("escape in ref", head, named("refs/cell/\u001b[31mgit-in"), "bundle-header"),
    refused(
      "non-UTF-8 ref",
      head,
      bundle({ header, lines: [...caps, nonUtf8], pack }),
      "bundle-header",
    ),
    refused("ref at another head", other, crafted(format, head, pack), "bundle-ref"),
    refused("uppercase oid", head, crafted(format, head.toUpperCase(), pack), "bundle-ref"),
    refused("short oid", head, crafted(format, head.slice(0, 39), pack), "bundle-ref"),
  ];
}

function packCases({ format, head, pack }: HeaderInput): CorpusCase[] {
  const flipped = pack.slice();
  flipped[20] = (flipped[20] ?? 0) ^ 0xff;
  const forged = pack.slice();
  new DataView(forged.buffer).setUint32(8, 1000);
  const badVersion = pack.slice();
  new DataView(badVersion.buffer).setUint32(4, 4);
  const truncated = pack.subarray(0, Math.floor(pack.byteLength / 2));
  const body = (bytesOfPack: Uint8Array): Uint8Array => crafted(format, head, bytesOfPack);
  return [
    refused("bad pack magic", head, body(concat(bytes("KCAP"), pack.subarray(4))), "pack-header"),
    refused("pack version 4", head, body(badVersion), "pack-header"),
    refused("short pack", head, body(pack.subarray(0, 8)), "pack-header"),
    {
      ...refused("object count over the bound", head, body(forged), "oversized"),
      limits: { maxObjects: 999 },
    },
    {
      ...refused("bundle over the byte bound", head, body(pack), "oversized"),
      limits: { maxBundleBytes: 64 },
    },
    refused("forged object count", head, body(forged), "integrity"),
    refused("truncated pack", head, body(truncated), "integrity"),
    refused("corrupted pack", head, body(flipped), "integrity"),
  ];
}

async function headerCases(
  repo: FixtureRepo,
  head: string,
  pack: Uint8Array,
): Promise<CorpusCase[]> {
  const { format } = repo;
  const input: HeaderInput = {
    format,
    head,
    pack,
    ref: `${head} refs/cell/git-in`,
    header: headerFor(format),
    caps: capsFor(format),
  };
  const other = await repo.commit(await repo.tree([]));
  return [...framingCases(input), ...refCases(input, other), ...packCases(input)];
}

async function prerequisiteCases(repo: FixtureRepo): Promise<CorpusCase[]> {
  const base = await repo.commit(
    await repo.tree([{ mode: FILE, name: "a", oid: await repo.blob("a\n") }]),
  );
  const tree = await repo.tree([{ mode: FILE, name: "a", oid: await repo.blob("b\n") }]);
  const head = await repo.commit(tree, [base]);
  const thin = await repo.pack(head, [base]);
  return [
    {
      name: "Git-written thin bundle",
      head,
      body: await repo.gitBundle(head, "refs/cell/git-in", base),
      reason: "bundle-prerequisite",
    },
    {
      name: "crafted prerequisite",
      head,
      body: bundle({
        header: headerFor(repo.format),
        lines: [...capsFor(repo.format), `-${base}`, `${head} refs/cell/git-in`],
        pack: thin,
      }),
      reason: "bundle-prerequisite",
    },
    {
      name: "missing prerequisite objects",
      head,
      body: crafted(repo.format, head, thin),
      reason: "integrity",
    },
  ];
}

async function objectCases(repo: FixtureRepo): Promise<CorpusCase[]> {
  const blob = await repo.blob("x\n");
  const tree = await repo.tree([{ mode: FILE, name: "x", oid: blob }]);
  const head = await repo.commit(tree);
  const unrelated = await repo.blob("unrelated\n");
  return [
    {
      name: "ref at a tree",
      head: tree,
      body: crafted(repo.format, tree, await repo.objects([tree, blob])),
      reason: "integrity",
    },
    {
      name: "pack without the head",
      head,
      body: crafted(repo.format, head, await repo.objects([tree, unrelated])),
      reason: "integrity",
    },
    {
      name: "commit without its tree",
      head,
      body: crafted(repo.format, head, await repo.objects([head, unrelated])),
      reason: "integrity",
    },
  ];
}

type Build = (
  repo: FixtureRepo,
  blob: string,
) => Promise<readonly RawEntry[]> | readonly RawEntry[];

/**
 * A commit whose root tree is built in a repository of its own, so the pack holds only this
 * case's objects and no other case's malformed object can be what gets it refused.
 */
async function rootCase(
  parent: FixtureRepo,
  name: string,
  build: Build,
  extra?: Omit<CorpusCase, "name" | "head" | "body">,
): Promise<CorpusCase> {
  const repo = await parent.fresh();
  const entries = await build(repo, await repo.blob("content\n"));
  const head = await repo.commit(await repo.tree(entries, extra?.unsorted !== true));
  return { name, head, body: crafted(repo.format, head, await repo.everything()), ...extra };
}

function file(name: string | Uint8Array, mode = FILE): Build {
  return (_, blob) => [{ mode, name, oid: blob }];
}

function links(pairs: readonly (readonly [string, string])[]): Build {
  return async (repo) => {
    const entries: RawEntry[] = [];
    for (const [path, target] of pairs)
      entries.push({ mode: LINK, name: path, oid: await repo.blob(target) });
    return entries;
  };
}

function nestedFile(outer: string, inner: string): Build {
  return async (repo, blob) => [await nested(repo, outer, inner, blob)];
}

const hookUnderDotGit: Build = async (repo) => {
  const hook = await repo.blob("#!/bin/sh\nexit 1\n");
  const hooks = await repo.tree([{ mode: "100755", name: "post-checkout", oid: hook }]);
  const dotgit = await repo.tree([{ mode: DIR, name: "hooks", oid: hooks }]);
  return [{ mode: DIR, name: ".git", oid: dotgit }];
};

const gitlink: Build = async (repo) => [
  { mode: "160000", name: "sub", oid: await repo.commit(await repo.tree([])) },
];

const secret = "ghp_" + "A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8";
const many: Build = (_, blob) =>
  Array.from({ length: 8 }, (_unused, index) => ({
    mode: FILE,
    name: `f${String(index)}`,
    oid: blob,
  }));

const treeBuilds: readonly (readonly [
  string,
  Build,
  Omit<CorpusCase, "name" | "head" | "body">?,
])[] = [
  ["hook under .git", hookUnderDotGit],
  ["case-folded .GIT", file(".GIT")],
  ["nested .git file", nestedFile("a", ".git")],
  ["HFS-ignorable .git", file(".g\u200cit")],
  ["NTFS short .git", file("GIT~1")],
  ["NTFS trailing-dot .git", file(".git. ")],
  ["node_modules", file("node_modules"), { reason: "denied-path" }],
  ["nested node_modules", nestedFile("pkg", "node_modules"), { reason: "denied-path" }],
  [".gitmodules", file(".gitmodules"), { reason: "denied-path" }],
  ["gitlink", gitlink, { reason: "unsafe-entry" }],
  ["denied credential file", file(".env"), { reason: "denied-path" }],
  ["dot-dot entry", file("..")],
  ["dot entry", file(".")],
  ["empty entry", file("")],
  ["slash in entry", file("a/../../b")],
  ["backslash in entry", file("a\\b"), { reason: "unsafe-entry" }],
  ["control byte in entry", file("a\u0001b"), { reason: "unsafe-entry" }],
  ["newline in entry", file("a\nb"), { reason: "unsafe-entry" }],
  ["C1 control in entry", file("a\u009bb"), { reason: "unsafe-entry" }],
  ["non-UTF-8 entry", file(new Uint8Array([0x61, 0xff, 0x62])), { reason: "unsafe-entry" }],
  ["group-writable mode", file("a", "100664"), { reason: "unsafe-entry" }],
  ["tree mode on a blob", file("d", DIR)],
  [
    "duplicate entries",
    (_: FixtureRepo, blob: string): readonly RawEntry[] => [
      { mode: FILE, name: "a", oid: blob },
      { mode: FILE, name: "a", oid: blob },
    ],
    { unsorted: true },
  ],
  [
    "credential content",
    async (repo: FixtureRepo): Promise<readonly RawEntry[]> => [
      { mode: FILE, name: "notes", oid: await repo.blob(`token=${secret}\n`) },
    ],
    { reason: "secret-content" },
  ],
  ["blob over the bound", file("a"), { limits: { maxBlobBytes: 4 }, reason: "oversized" }],
  ["entries over the bound", many, { limits: { maxEntries: 4 }, reason: "oversized" }],
  [
    "expanded bytes over the bound",
    many,
    { limits: { maxExpandedBytes: 40 }, reason: "oversized" },
  ],
  ["parent link", links([["l", "../outside"]]), { reason: "unsafe-entry" }],
  ["absolute link", links([["l", "/etc/passwd"]]), { reason: "unsafe-entry" }],
  ["link into .git", links([["l", ".git/config"]]), { reason: "unsafe-entry" }],
  [
    "chained escape",
    links([
      ["d", "."],
      ["e", "d/.."],
    ]),
    { reason: "unsafe-entry" },
  ],
  [
    "link loop",
    links([
      ["a", "b"],
      ["b", "a"],
    ]),
    { reason: "unsafe-entry" },
  ],
  ["control byte in link", links([["l", "a\u0001"]]), { reason: "unsafe-entry" }],
  ["empty link", links([["l", ""]]), { reason: "unsafe-entry" }],
  ["credential in link", links([["l", secret]]), { reason: "secret-content" }],
];

async function treeCases(repo: FixtureRepo): Promise<CorpusCase[]> {
  const cases: CorpusCase[] = [];
  for (const [name, build, extra] of treeBuilds)
    cases.push(await rootCase(repo, name, build, extra));
  return cases;
}

const SIGNATURE = "cell <cell@example.com> 1700000000 +0000";

/** A head commit over a clean tree whose parent carries `entries`, all in a repository of its own. */
async function historyCase(parent: FixtureRepo, name: string, build: Build): Promise<CorpusCase> {
  const repo = await parent.fresh();
  const old = await repo.commit(await repo.tree(await build(repo, await repo.blob("old\n"))));
  const clean = await repo.tree([{ mode: FILE, name: "a", oid: await repo.blob("a\n") }]);
  const head = await repo.commit(clean, [old]);
  return {
    name,
    head,
    body: crafted(repo.format, head, await repo.everything()),
    reason: "integrity",
  };
}

const unsafeGitmodules: Build = async (repo) => [
  {
    mode: FILE,
    name: ".gitmodules",
    oid: await repo.blob('[submodule "../../escape"]\n\tpath = x\n\turl = https://example.com/x\n'),
  },
];

/**
 * Bundles the host tree policy never sees a reason to refuse, because the fault lies in an object
 * it does not read: only Git's strict object checks refuse them.
 */
export async function buildStrictCases(parent: FixtureRepo): Promise<CorpusCase[]> {
  const repo = await parent.fresh();
  const tree = await repo.tree([{ mode: FILE, name: "a", oid: await repo.blob("a\n") }]);
  const head = await repo.rawCommit(
    `tree ${tree}\nauthor no-email 1700000000 +0000\ncommitter ${SIGNATURE}\n\nfixture\n`,
  );
  return [
    {
      name: "malformed head commit header",
      head,
      body: crafted(repo.format, head, await repo.everything()),
      reason: "integrity",
    },
    await historyCase(parent, "unsafe .gitmodules in history", unsafeGitmodules),
    await historyCase(parent, "zero-padded mode in history", async (inner, blob) => [
      { mode: "040000", name: "d", oid: await inner.tree([{ mode: FILE, name: "x", oid: blob }]) },
    ]),
  ];
}

/** Every malicious bundle the importer must refuse, built with host Git in `repo`. */
export async function buildCorpus(repo: FixtureRepo): Promise<CorpusCase[]> {
  const blob = await repo.blob("content\n");
  const head = await repo.commit(await repo.tree([{ mode: FILE, name: "a", oid: blob }]));
  const pack = await repo.pack(head);
  return [
    ...(await headerCases(repo, head, pack)),
    ...(await prerequisiteCases(repo)),
    ...(await objectCases(repo)),
    ...(await treeCases(repo)),
    ...(await buildStrictCases(repo)),
  ];
}

/** An ordinary repository bundled by Git itself, with the checkout the import must return. */
export async function buildRoundTrip(repo: FixtureRepo): Promise<RoundTrip> {
  const readme = bytes("# fixture\n");
  const script = bytes("#!/bin/sh\necho ok\n");
  const binary = Uint8Array.from({ length: 256 }, (_, index) => index);
  const empty = new Uint8Array();
  const src = await repo.tree([
    { mode: FILE, name: "binary.bin", oid: await repo.blob(binary) },
    { mode: FILE, name: "empty", oid: await repo.blob(empty) },
    { mode: LINK, name: "up", oid: await repo.blob("../README.md") },
  ]);
  const root = await repo.tree([
    { mode: FILE, name: "README.md", oid: await repo.blob(readme) },
    { mode: "100755", name: "run.sh", oid: await repo.blob(script) },
    { mode: DIR, name: "src", oid: src },
    { mode: LINK, name: "lib", oid: await repo.blob("src") },
  ]);
  const base = await repo.commit(await repo.tree([]));
  const head = await repo.commit(root, [base]);
  return {
    head,
    body: await repo.gitBundle(head, "refs/cell/git-in"),
    expected: [
      { path: "README.md", type: "file", mode: 0o644, data: readme },
      { path: "lib", type: "symlink", link: "src" },
      { path: "run.sh", type: "file", mode: 0o755, data: script },
      { path: "src", type: "directory" },
      { path: "src/binary.bin", type: "file", mode: 0o644, data: binary },
      { path: "src/empty", type: "file", mode: 0o644, data: empty },
      { path: "src/up", type: "symlink", link: "../README.md" },
    ],
  };
}
