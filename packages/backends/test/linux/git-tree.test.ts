import { workspacePath } from "@cell/contract";
import { WorkPacer } from "@cell/executor";
import { expect, test } from "bun:test";

import {
  DEFAULT_GIT_IMPORT_LIMITS,
  type GitImportLimits,
  GitImportRefusal,
} from "#linux-git-bundle";
import {
  type GitObject,
  importedEntries,
  isProtectedComponent,
  parseObjectBatch,
  treeRows,
} from "#linux-git-tree";

import { bytes, concat } from "./git-fixture.js";

const oid = (char: string): string => char.repeat(40);
const head = oid("c");
const root = oid("d");

type Raw = readonly [mode: string, name: string | Uint8Array, oid: string];

function rawTree(entries: readonly Raw[]): Uint8Array {
  return concat(
    ...entries.map(([mode, name, id]) =>
      concat(
        bytes(`${mode} `),
        typeof name === "string" ? bytes(name) : name,
        new Uint8Array([0]),
        Uint8Array.from(Buffer.from(id, "hex")),
      ),
    ),
  );
}

function store(
  entries: readonly Raw[],
  extra: readonly (readonly [string, GitObject])[] = [],
): Map<string, GitObject> {
  return new Map<string, GitObject>([
    [head, { type: "commit", data: bytes(`tree ${root}\nauthor x\n\nmsg\n`) }],
    [root, { type: "tree", data: rawTree(entries) }],
    [oid("1"), { type: "blob", data: bytes("hello") }],
    ...extra,
  ]);
}

async function refusal(run: () => Promise<unknown>): Promise<string> {
  try {
    await run();
  } catch (error) {
    if (error instanceof GitImportRefusal) return error.reason;
    throw error;
  }
  return "accepted";
}

const unpaced = (): WorkPacer => new WorkPacer(() => undefined);

function entriesRefusal(
  rows: Parameters<typeof importedEntries>[0],
  objects: Parameters<typeof importedEntries>[1],
): Promise<string> {
  return refusal(() => importedEntries(rows, objects, unpaced()));
}

const walked = (
  objects: ReadonlyMap<string, GitObject>,
  limits: Partial<GitImportLimits> = {},
): ReturnType<typeof treeRows> =>
  treeRows(objects, head, "sha1", { ...DEFAULT_GIT_IMPORT_LIMITS, ...limits }, unpaced());

function walk(
  entries: readonly Raw[],
  extra: readonly (readonly [string, GitObject])[] = [],
  limits: Partial<GitImportLimits> = {},
): Promise<string> {
  return refusal(() => walked(store(entries, extra), limits));
}

// Kills: mapping a raw mode to the wrong kind, dropping a nested row, or misreading a blob size.
test("regular, executable, link and nested tree rows walk in tree order", async () => {
  const sub = oid("2");
  const objects = store(
    [
      ["100644", "a", oid("1")],
      ["100755", "b", oid("1")],
      ["120000", "c", oid("1")],
      ["40000", "d", sub],
    ],
    [[sub, { type: "tree", data: rawTree([["100644", "e", oid("1")]]) }]],
  );
  expect(await walked(objects)).toEqual([
    { path: "a", kind: "file", oid: oid("1"), size: 5 },
    { path: "b", kind: "executable", oid: oid("1"), size: 5 },
    { path: "c", kind: "symlink", oid: oid("1"), size: 5 },
    { path: "d", kind: "directory", oid: sub, size: 0 },
    { path: "d/e", kind: "file", oid: oid("1"), size: 5 },
  ]);
});

// Kills: accepting a gitlink, canonicalising a mode the way `git ls-tree` prints it, or reading
// the mode allowlist through an inherited Object.prototype key.
test.each([
  "160000",
  "100664",
  "100600",
  "120755",
  "040000",
  "40755",
  "644",
  "constructor",
  "__proto__",
  "toString",
  "hasOwnProperty",
  "valueOf",
])("raw mode %s is refused", async (mode) => {
  expect(await walk([[mode, "x", oid("1")]])).toBe("unsafe-entry");
});

// Kills: letting a traversal, separator, control-character or protected path through.
test.each([
  ["..", "unsafe-entry"],
  [".", "unsafe-entry"],
  ["", "unsafe-entry"],
  ["a/b", "unsafe-entry"],
  ["a\\b", "unsafe-entry"],
  ["a\u0007b", "unsafe-entry"],
  ["a\u0085b", "unsafe-entry"],
  [".git", "denied-path"],
  [".GIT", "denied-path"],
  ["node_modules", "denied-path"],
  [".gitmodules", "denied-path"],
  ["id_rsa", "denied-path"],
])("entry %j is refused as %s", async (name, reason) => {
  expect(await walk([["100644", name, oid("1")]])).toBe(reason);
});

// Kills: decoding names lossily, so invalid UTF-8 would be replaced rather than refused.
test("a non-UTF-8 name is refused", async () => {
  expect(await walk([["100644", new Uint8Array([0x61, 0xc0, 0x80]), oid("1")]])).toBe(
    "unsafe-entry",
  );
});

// Kills: applying the credential filename rule to directories, which the contract exempts.
test("a directory with a denied file basename is allowed", async () => {
  const sub = oid("2");
  expect(
    await walk([["40000", ".env", sub]], [[sub, { type: "tree", data: new Uint8Array() }]]),
  ).toBe("accepted");
});

// Kills: accepting two entries for one path, which a checkout would silently collapse.
test("a duplicate entry is refused", async () => {
  expect(
    await walk([
      ["100644", "a", oid("1")],
      ["100644", "a", oid("1")],
    ]),
  ).toBe("unsafe-entry");
});

// Kills: trusting an entry's mode without checking the object it names, or a missing object.
test("entries must name objects of their own type", async () => {
  expect(await walk([["40000", "d", oid("1")]])).toBe("integrity");
  expect(await walk([["100644", "a", oid("9")]])).toBe("integrity");
  expect(await refusal(() => walked(new Map()))).toBe("integrity");
});

// Kills: comparing `.git` exactly, missing the spellings HFS+ and NTFS resolve to it.
test.each([
  ".git",
  ".GIT",
  ".g‌it",
  ".git.",
  ".git ",
  "GIT~1",
  ".git::$INDEX_ALLOCATION",
  "Node_Modules",
  "GITMOD~1",
  "gitmod~4",
  "GI7EBA~1",
  "gi7eb~12",
  "gi7eba~9. ",
])("%j is a protected component", (component) => {
  expect(isProtectedComponent(component)).toBe(true);
});

// Kills: protecting components that only contain `.git` as a substring.
test.each([".github", "git", ".gitignore", "a.git", "node_modules2", ".gitmodulesx", "gi7ebb~1"])(
  "%j is not protected",
  (component) => {
    expect(isProtectedComponent(component)).toBe(false);
  },
);

const suffixes = ["", ".", " ", ". .", " . ", "\t", "\u00a0", ". x", ".x", " .é", "\u200c. \u200c"];

// Kills: removing more or less than the final run of dots and spaces from a name, or reading that
// run before the ignorable code points between them are gone.
test("a name keeps its meaning under any ending", () => {
  const strip = (name: string): string =>
    name.replaceAll(/[\u200c-\u200f\u202a-\u202e\u206a-\u206f\ufeff]/gu, "").replace(/[. ]+$/u, "");
  const spellings = new Set([
    ".git",
    "git~1",
    ".gitmodules",
    "node_modules",
    "gitmod~3",
    "gi7eba~2",
  ]);
  for (const base of [...spellings, ".gi", "a", "..", " ", ""]) {
    for (const first of suffixes) {
      for (const second of suffixes) {
        const name = base + first + second;
        expect([name, isProtectedComponent(name)]).toEqual([name, spellings.has(strip(name))]);
      }
    }
  }
});

// Kills: folding that tries every run of dots and spaces from each of its places, whose work grows
// with the square of the run and passes the time a test has.
test("a long run of dots and spaces folds in linear work", () => {
  const run = ". ".repeat(60_000);
  expect(isProtectedComponent(`${run}x`)).toBe(false);
  expect(isProtectedComponent(`.git${run}x`)).toBe(false);
  expect(isProtectedComponent(`.git${run}`)).toBe(true);
});

// Kills: skipping the entry, per-blob, expanded-byte or path-length bounds.
test("walk bounds refuse oversized trees", async () => {
  const entries: Raw[] = [
    ["100644", "a", oid("1")],
    ["100644", "b", oid("1")],
  ];
  expect(await walk(entries, [], { maxEntries: 1 })).toBe("oversized");
  expect(await walk(entries, [], { maxBlobBytes: 4 })).toBe("oversized");
  expect(await walk(entries, [], { maxExpandedBytes: 9 })).toBe("oversized");
  expect(await walk(entries, [], { maxPathBytes: 0 })).toBe("unsafe-entry");
  expect(await walk(entries)).toBe("accepted");
});

/** `depth` nested directories whose innermost one holds `count` files. */
function nested(depth: number, count: number): Map<string, GitObject> {
  let id = "e".repeat(40);
  const objects = store([]).set(id, { type: "tree", data: rawTree(names(count)) });
  for (let level = 1; level <= depth; level += 1) {
    const child = id;
    id = level === depth ? root : level.toString(16).padStart(40, "0");
    objects.set(id, { type: "tree", data: rawTree([["40000", "d", child]]) });
  }
  return objects;
}

// Kills: bounding the length of each path but not of all of them together, or counting only the
// names, only the files or only the directories.
test("the bytes of all the paths together are bounded", async () => {
  const objects = nested(3, 2);
  // d, d/d, d/d/d and two files below it.
  const total = 1 + 3 + 5 + 8 + 8;
  expect(await walked(objects, { maxTotalPathBytes: total })).toHaveLength(5);
  expect(await refusal(() => walked(objects, { maxTotalPathBytes: total - 1 }))).toBe("oversized");
  expect(await walked(nested(1900, 3000))).toHaveLength(4900);
  expect(await refusal(() => walked(nested(1900, 4000)))).toBe("oversized");
});

// Kills: measuring a nested path by its own name, or a multi-byte name by its characters.
test("a nested path is measured whole and in bytes", async () => {
  const inner: [string, GitObject] = [
    oid("2"),
    { type: "tree", data: rawTree([["100644", "é", oid("1")]]) },
  ];
  expect(await walk([["40000", "ü", oid("2")]], [inner], { maxPathBytes: 5 })).toBe("accepted");
  expect(await walk([["40000", "ü", oid("2")]], [inner], { maxPathBytes: 4 })).toBe("unsafe-entry");
});

// Kills: holding only each name to the contract's lengths, or letting a whole path one byte longer
// than the contract allows pass the walk.
test("a path is held to the contract's own length limit", async () => {
  const ancestors = ["b".repeat(128), ...Array.from({ length: 15 }, () => "d".repeat(255))];
  const refusedAt = async (pathBytes: number): Promise<string> => {
    const name = "f".repeat(pathBytes - Buffer.byteLength(`${ancestors.join("/")}/`));
    expect(workspacePath.safeParse(name).success).toBe(true);
    expect(workspacePath.safeParse([...ancestors, name].join("/")).success).toBe(pathBytes <= 4095);
    let tree: Raw = ["100644", name, oid("1")];
    const extra = ancestors.toReversed().map((ancestor, level): [string, GitObject] => {
      const id = (level + 2).toString(16).padStart(40, "0");
      const data = rawTree([tree]);
      tree = ["40000", ancestor, id];
      return [id, { type: "tree", data }];
    });
    return await walk([tree], extra);
  };
  expect(await refusedAt(4095)).toBe("accepted");
  expect(await refusedAt(4096)).toBe("unsafe-entry");
});

// Kills: checking the policy only on the first component, or only on the last one of a path.
test("a refused name is refused at any depth", async () => {
  for (const [name, reason] of [
    [".git", "denied-path"],
    ["..", "unsafe-entry"],
    ["id_rsa", "denied-path"],
  ] as const) {
    const leaf: [string, GitObject] = [
      oid("2"),
      { type: "tree", data: rawTree([["100644", name, oid("1")]]) },
    ];
    expect(await walk([["40000", "a", oid("2")]], [leaf])).toBe(reason);
  }
  const below: [string, GitObject] = [oid("2"), { type: "tree", data: rawTree(names(1)) }];
  expect(await walk([["40000", ".git", oid("2")]], [below])).toBe("denied-path");
});

// Kills: walking a repeated subtree without counting each occurrence against the entry bound.
test("a subtree repeated through nesting is bounded", async () => {
  const extra: (readonly [string, GitObject])[] = [];
  let child = oid("1");
  let mode = "100644";
  for (const level of ["2", "3", "4", "5", "6", "7", "8"]) {
    extra.push([
      oid(level),
      {
        type: "tree",
        data: rawTree([
          [mode, "x", child],
          [mode, "y", child],
        ]),
      },
    ]);
    child = oid(level);
    mode = "40000";
  }
  expect(await walk([["40000", "t", child]], extra, { maxEntries: 200 })).toBe("oversized");
});

// Kills: accepting a truncated raw tree or a commit without a tree line.
test("malformed raw objects fail integrity", async () => {
  const truncated = rawTree([["100644", "a", oid("1")]]).subarray(0, 10);
  expect(await walk([], [[root, { type: "tree", data: truncated }]])).toBe("integrity");
  expect(await walk([], [[head, { type: "commit", data: bytes("parent x\n") }]])).toBe("integrity");
});

/** Walks one root tree, recording the length of every slice the walk takes of its object. */
async function slicesTaken(
  data: Uint8Array,
  limits: Partial<GitImportLimits> = {},
): Promise<{ readonly reason: string; readonly slices: readonly number[] }> {
  const slices: number[] = [];
  Object.defineProperty(data, "subarray", {
    value: (start: number, end: number) => {
      slices.push(end - start);
      return Uint8Array.prototype.subarray.call(data, start, end);
    },
  });
  const objects = store([]).set(root, { type: "tree", data });
  return { reason: await refusal(() => walked(objects, limits)), slices };
}

const names = (count: number): Raw[] =>
  Array.from({ length: count }, (_, index) => ["100644", `f${String(index)}`, oid("1")]);

// Kills: reading a whole tree object before its entries are counted, so the entries past the
// allowance are built, or decide the outcome, before the tree is refused.
test("a tree is refused at the first entry past the allowance", async () => {
  const limits = { maxEntries: 8 };
  expect((await slicesTaken(rawTree(names(8)), limits)).reason).toBe("accepted");
  const first = await slicesTaken(rawTree(names(9)), limits);
  expect(first.reason).toBe("oversized");
  expect(await slicesTaken(rawTree(names(5000)), limits)).toEqual(first);
  // Bytes after that entry are never parsed, so nothing they hold changes the reason.
  expect(await slicesTaken(concat(rawTree(names(9)), bytes("no entry")), limits)).toEqual(first);
});

// Kills: counting the allowance per tree object, so nested or repeated trees pass it together.
test("the entry allowance covers nested and repeated trees", async () => {
  const inner: [string, GitObject] = [oid("2"), { type: "tree", data: rawTree(names(3)) }];
  const entries: Raw[] = [
    ["40000", "a", oid("2")],
    ["40000", "b", oid("2")],
  ];
  expect(await walk(entries, [inner], { maxEntries: 8 })).toBe("accepted");
  expect(await walk(entries, [inner], { maxEntries: 7 })).toBe("oversized");
});

// Kills: building the text of an entry's mode or name before its length is checked.
test("an entry with an oversized mode or name is refused before it is read", async () => {
  const long = "9".repeat(DEFAULT_GIT_IMPORT_LIMITS.maxPathBytes + 1);
  const entries: Raw[] = [
    ["100644", long, oid("1")],
    [long, "a", oid("1")],
  ];
  for (const entry of entries)
    expect(await slicesTaken(rawTree([entry]))).toEqual({ reason: "unsafe-entry", slices: [] });
});

// Kills: reading an object batch past a missing object or an unterminated body.
test("object batches parse exactly and refuse missing objects", async () => {
  const good = bytes(`${oid("1")} blob 3\nabc\n${oid("2")} tree 0\n\n`);
  const parsed = await parseObjectBatch(good, "sha1", unpaced());
  expect(parsed.get(oid("1"))?.type).toBe("blob");
  expect([...(parsed.get(oid("1"))?.data ?? [])]).toEqual([...bytes("abc")]);
  expect(
    await refusal(() => parseObjectBatch(bytes(`${oid("1")} missing\n`), "sha1", unpaced())),
  ).toBe("integrity");
  expect(
    await refusal(() => parseObjectBatch(bytes(`${oid("1")} blob 3\nabcd`), "sha1", unpaced())),
  ).toBe("integrity");
  expect(
    await refusal(() => parseObjectBatch(bytes(`${oid("1")} tag 0\n\n`), "sha1", unpaced())),
  ).toBe("integrity");
});

// Kills: copying every object out of the batch, which holds a second copy of the output in memory.
test("parsed objects share the batch output rather than copying it", async () => {
  const batch = bytes(`${oid("1")} blob 3\nabc\n`);
  expect((await parseObjectBatch(batch, "sha1", unpaced())).get(oid("1"))?.data.buffer).toBe(
    batch.buffer,
  );
});

async function linkEntries(links: readonly (readonly [string, string])[]): Promise<string> {
  const objects = new Map<string, GitObject>();
  const rows = links.map(([path, link], index) => {
    const id = String(index).padStart(40, "0");
    objects.set(id, { type: "blob", data: bytes(link) });
    return { path, kind: "symlink" as const, oid: id, size: bytes(link).byteLength };
  });
  return await entriesRefusal(rows, objects);
}

// Kills: checking each link lexically alone, missing an escape through another link.
test.each([
  [[["l", "../x"]], "unsafe-entry"],
  [[["l", "/etc"]], "unsafe-entry"],
  [
    [
      ["d", "."],
      ["e", "d/.."],
    ],
    "unsafe-entry",
  ],
  [
    [
      ["a", "b"],
      ["b", "a"],
    ],
    "unsafe-entry",
  ],
  [[["l", "sub/.git/hooks"]], "unsafe-entry"],
  [[["l", "x\u0001"]], "unsafe-entry"],
  [[["l", "x\\y"]], "unsafe-entry"],
  [[["l", ""]], "unsafe-entry"],
  [
    [
      ["d", "sub"],
      ["l", "d/../x"],
    ],
    "accepted",
  ],
  [[["s/l", "../x"]], "accepted"],
] as const)("links %j resolve to %s", async (links, reason) => {
  expect(await linkEntries(links)).toBe(reason);
});

// Kills: resolving a link component longer than any name, measuring one in characters rather than
// bytes, or holding only a target's first component to the limit.
test("a link component is held to the length of a name", async () => {
  for (const [part, reason] of [
    ["a".repeat(255), "accepted"],
    ["a".repeat(256), "unsafe-entry"],
    ["é".repeat(127) + "a", "accepted"],
    ["é".repeat(128), "unsafe-entry"],
    [".".repeat(4095), "unsafe-entry"],
    [".".repeat(4094) + "a", "unsafe-entry"],
  ] as const) {
    expect(await linkEntries([["l", part]])).toBe(reason);
    if (part.length < 4000) expect(await linkEntries([["l", `d/${part}/e`]])).toBe(reason);
  }
});

// Kills: dropping the credential scan of file content or link targets.
test("credential content is refused in files and links", async () => {
  const secret = "ghp_" + "A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8";
  expect(await linkEntries([["l", secret]])).toBe("secret-content");
  const data = bytes(`token=${secret}\n`);
  const rows = [{ path: "a", kind: "file" as const, oid: oid("1"), size: data.byteLength }];
  const objects = new Map([[oid("1"), { type: "blob", data }]]);
  expect(await entriesRefusal(rows, objects)).toBe("secret-content");
});

// Kills: trusting the row size instead of the blob actually returned.
test("a blob whose size differs from its row fails integrity", async () => {
  const rows = [{ path: "a", kind: "file" as const, oid: oid("1"), size: 4 }];
  expect(
    await entriesRefusal(rows, new Map([[oid("1"), { type: "blob", data: bytes("abc") }]])),
  ).toBe("integrity");
  expect(await entriesRefusal(rows, new Map())).toBe("integrity");
});

function deepLinks(count: number): Promise<string> {
  const dir = Array.from({ length: 900 }, () => "d").join("/");
  const target = Array.from({ length: 2040 }, () => "x").join("/");
  return linkEntries(
    Array.from({ length: count }, (_, index) => [`${dir}/l${String(index)}`, target]),
  );
}

// Kills: link resolution without a total work bound, or one that counts the components of a link
// but not the text of the paths they resolve to, which the manifest check compares for each one.
test("link resolution work is bounded across the whole tree", async () => {
  expect(await deepLinks(10)).toBe("accepted");
  expect(await deepLinks(40)).toBe("oversized");
});

// Kills: a link work bound that counts the paths components resolve to but not the folding of each
// component's own name.
test("folding the names of link components counts towards the work bound", async () => {
  const target = Array.from({ length: 15 }, () => "n".repeat(255)).join("/");
  const longNames = (count: number): Promise<string> =>
    linkEntries(Array.from({ length: count }, (_, index) => [`l${String(index)}`, target]));
  expect(await longNames(1000)).toBe("accepted");
  expect(await longNames(3000)).toBe("oversized");
});

// Kills: a link work bound that an ordinary tree of many short links reaches.
test("a tree of many ordinary links is accepted", async () => {
  const links = Array.from({ length: 50_000 }, (_, index): [string, string] => [
    `packages/app/src/components/icons/l${String(index)}`,
    "../../../../shared/assets/icon.svg",
  ]);
  expect(await linkEntries(links)).toBe("accepted");
});
