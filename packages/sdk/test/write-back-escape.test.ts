import { expect, test } from "bun:test";

import type { WriteBackRejectionReason, WriteBackResult } from "../src/index.js";

import { isProtectedName } from "../src/write-back-policy.js";
import { inTemp } from "./concrete-fixtures.js";
import {
  apply,
  blob,
  bundle,
  bundleReply,
  clientFiles,
  commit,
  commitFile,
  type Fixture,
  git,
  gitBytes,
  objectFiles,
  rawTree,
  REF,
  repositories,
  writeBack,
} from "./write-back-fixtures.js";

/** Runs one attack and requires its refusal, with no file of the client changed or added. */
async function refuses(
  reason: WriteBackRejectionReason,
  attack: (fixture: Fixture) => Promise<WriteBackResult>,
): Promise<void> {
  await inTemp(async (dir) => {
    const fixture = await repositories(dir);
    const files = await clientFiles(fixture.client);
    expect(await attack(fixture)).toEqual({ outcome: "rejected", reason });
    expect(await clientFiles(fixture.client)).toEqual(files);
  });
}

async function goodCommit(fixture: Fixture): Promise<string> {
  return await commitFile(fixture, ["src", "ok"]);
}

// Kills: accepting a bundle that names another ref, a working ref, or more refs than the expected one.
test.each([
  [["refs/heads/main"]],
  [["refs/cell/out/lease-2"]],
  [[REF, "refs/heads/extra"]],
  [["refs/heads/extra", REF]],
])("refuses a bundle advertising %j", async (refs) => {
  await refuses("bundle-ref", async (fixture) => {
    const head = await goodCommit(fixture);
    const body = await bundle(fixture, head, refs);
    return await apply(fixture.client, bundleReply(fixture.base, head, body.byteLength), body);
  });
});

// Kills: trusting the advertised tip, or the replied head, without comparing the two.
test("refuses a head that differs from the reply", async () => {
  await refuses("bundle-ref", async (fixture) => {
    const body = await bundle(fixture, await goodCommit(fixture));
    const other = await commitFile(fixture, ["other"]);
    return await apply(fixture.client, bundleReply(fixture.base, other, body.byteLength), body);
  });
});

// Kills: creating the ref at a tag object instead of requiring a commit.
test("refuses a head that is a tag object", async () => {
  await refuses("bundle-ref", async (fixture) => {
    const { lease } = fixture;
    await git(lease, "tag", "-a", "-m", "tag", "tagged", await goodCommit(fixture));
    return await writeBack(fixture, await git(lease, "rev-parse", "refs/tags/tagged"));
  });
});

/** Rewrites the text header of an honest bundle, leaving the pack bytes alone. */
function rewrite(body: Uint8Array, from: string | RegExp, to: string): Uint8Array {
  const text = Buffer.from(body).toString("latin1");
  const changed = text.replace(from, () => to);
  expect(changed).not.toBe(text);
  return Buffer.from(changed, "latin1");
}

// Kills: importing against a base that the client does not have.
test("refuses a base missing from the client", async () => {
  await refuses("base-missing", async (fixture) => {
    const { lease, base } = fixture;
    const unknown = await commit(lease, await git(lease, "rev-parse", "HEAD^{tree}"), base);
    const ahead = { ...fixture, base: unknown };
    return await writeBack(ahead, await goodCommit(ahead));
  });
});

// Kills: accepting a base that exists locally but is not a commit.
test("refuses a base that is a tree", async () => {
  await refuses("base-missing", async (fixture) => {
    const head = await goodCommit(fixture);
    const tree = await git(fixture.lease, "rev-parse", "HEAD^{tree}");
    const body = rewrite(await bundle(fixture, head), "-" + fixture.base, "-" + tree);
    return await apply(fixture.client, bundleReply(tree, head, body.byteLength), body);
  });
});

// Kills: not comparing the bundle's prerequisite with the replied base, or allowing none or several.
test.each(["other", "none", "extra"])("refuses the wrong prerequisites (%s)", async (which) => {
  await refuses("bundle-prerequisite", async (fixture) => {
    const { client, base, older } = fixture;
    const head = await goodCommit(fixture);
    const honest = await bundle(fixture, head);
    const lines: Record<string, string> = {
      other: `-${older} \n`,
      none: "",
      extra: `-${base} \n-${older} \n`,
    };
    const body = rewrite(honest, /^-.*\n/m, lines[which] ?? "");
    return await apply(client, bundleReply(base, head, body.byteLength), body);
  });
});

// Kills: accepting unrelated history whose bundle only claims to build on the base.
test("refuses a head that does not descend from the base", async () => {
  await refuses("not-descendant", async (fixture) => {
    const { client, lease, base } = fixture;
    const tree = await rawTree(lease, [
      { mode: "100644", name: "orphan", oid: await blob(lease, "orphan\n") },
    ]);
    const head = await commit(lease, tree);
    const signature = "# v2 git bundle\n";
    const body = rewrite(await bundle(fixture, head), signature, `${signature}-${base} \n`);
    return await apply(client, bundleReply(base, head, body.byteLength), body);
  });
});

// Kills: applying a truncated or padded body, or comparing its length after the import.
test.each([-1, 1])("refuses a body %d bytes away from its declared length", async (delta) => {
  await refuses("body-length", async (fixture) => {
    const head = await goodCommit(fixture);
    const body = await bundle(fixture, head);
    const padded = Buffer.concat([body, Buffer.alloc(1)]).subarray(0, body.byteLength + delta);
    return await apply(fixture.client, bundleReply(fixture.base, head, body.byteLength), padded);
  });
});

// Kills: ignoring index-pack's failure on a damaged pack, or bytes after the pack that Git skips.
test.each(["truncated", "corrupt", "trailing"])("refuses a %s pack", async (damage) => {
  await refuses("integrity", async (fixture) => {
    const head = await goodCommit(fixture);
    const honest = Buffer.from(await bundle(fixture, head));
    const corrupt = Buffer.from(honest);
    corrupt[honest.byteLength - 1] = (honest.at(-1) ?? 0) ^ 1;
    const bodies: Record<string, Uint8Array> = {
      truncated: honest.subarray(0, -30),
      corrupt,
      trailing: Buffer.concat([honest, Buffer.from("junk")]),
    };
    const body = bodies[damage] ?? honest;
    return await apply(fixture.client, bundleReply(fixture.base, head, body.byteLength), body);
  });
});

// Kills: accepting an unknown bundle version, an extra capability, or a header that never ends.
test.each([
  ["# v2 git bundle\n", "# v4 git bundle\n"],
  ["# v2 git bundle\n", "# v3 git bundle\n@object-format=sha1\n@filter=blob:none\n"],
  ["# v2 git bundle\n", "# v3 git bundle\n@object-format=sha256\n"],
  ["# v2 git bundle\n", "# v2 git bundle" + "x".repeat(65_536) + "\n"],
])("refuses the bundle header rewritten from %j to %j", async (from, to) => {
  const reason = to.includes("@filter") ? "bundle-ref" : "bundle-header";
  await refuses(reason, async (fixture) => {
    const head = await goodCommit(fixture);
    const body = rewrite(await bundle(fixture, head), from, to);
    return await apply(fixture.client, bundleReply(fixture.base, head, body.byteLength), body);
  });
});

// Kills: relying on the walk alone for names that Git's own object check already refuses.
test.each([
  [[".git", "config"]],
  [[".GIT", "hooks", "post-checkout"]],
  [["sub", ".g\u200cit", "config"]],
  [["sub", "git~1", "config"]],
  [["sub", "..", "outside"]],
  [[".", "file"]],
  [["../outside"]],
])("refuses the tree path %j on receipt", async (path) => {
  await refuses("integrity", async (fixture) => {
    return await writeBack(fixture, await commitFile(fixture, path));
  });
});

// Kills: dropping the walk's own protected-name check, for names that Git's object check lets through.
test.each([
  [["node_modules", "pkg", "index.js"]],
  [["packages", "Node_Modules", "x"]],
  [["node_modules. ", "x"]],
  [["node_module\u017f", "x"]],
  [[".gitmodules"]],
  [["sub", ".GitModules"]],
])("refuses the protected path %j", async (path) => {
  await refuses("denied-path", async (fixture) => {
    return await writeBack(fixture, await commitFile(fixture, path));
  });
});

// Kills: narrowing the protected spellings to exact lower-case names, or widening them to look-alikes.
test("folds HFS+, NTFS and case spellings of the protected names", () => {
  const spellings = [
    ".git",
    ".GIT",
    ".g\u200cit",
    "\ufeff.git",
    ".git. .",
    ".git::$INDEX_ALLOCATION",
    ".git ::$INDEX_ALLOCATION",
    "GIT~1",
    "NODE_modules",
    "node_module\u017f",
    "node_module\u017f. ",
    ".gitmodules",
    "GITMOD~4",
    "gi7eba~1",
    "gi7eb~10",
  ];
  expect(spellings.filter((name) => !isProtectedName(name))).toEqual([]);
  const ordinary = [".github", ".gitignore", "git", "git~2", "gitmod~5", "node_module", "gi7e~1"];
  expect(ordinary.filter(isProtectedName)).toEqual([]);
});

// Kills: removing more or less than the final run of dots and spaces from a name, or doing so in
// work that grows with the square of a run, which passes the time a test has.
test("a protected name is recognised under any run of trailing dots and spaces", () => {
  const run = ". ".repeat(60_000);
  for (const ending of ["", ".", " ", ". .", " . ", run]) {
    expect(isProtectedName(`.git${ending}`)).toBe(true);
    expect(isProtectedName(`Node_Modules${ending}:x`)).toBe(true);
    expect(isProtectedName(`.git${ending}\t`)).toBe(false);
    expect(isProtectedName(`${ending}x`)).toBe(false);
  }
  expect(isProtectedName(`.git${run}x`)).toBe(false);
  expect(isProtectedName(run)).toBe(false);
});

// Kills: checking only the head commit, which hides what an earlier new commit holds.
test("refuses a denied path that a later commit removes", async () => {
  await refuses("denied-path", async (fixture) => {
    const bad = await commitFile(fixture, ["node_modules", "x"]);
    const clean = await git(fixture.lease, "rev-parse", "HEAD^{tree}");
    return await writeBack(fixture, await commit(fixture.lease, clean, bad));
  });
});

// Kills: skipping an entry the walk cannot read, such as a submodule commit.
test("refuses a gitlink", async () => {
  await refuses("unsafe-entry", async (fixture) => {
    const { lease, base } = fixture;
    const tree = await rawTree(lease, [{ mode: "160000", name: "module", oid: base }]);
    return await writeBack(fixture, await commit(lease, tree, base));
  });
});

// Kills: dropping the per-name grammar, which refuses control bytes, backslashes and invalid UTF-8.
test.each([
  ["a\\b", "backslash"],
  ["a\nb", "newline"],
  [new Uint8Array([0x61, 0xff]), "invalid UTF-8"],
])("refuses the unsafe name %j (%s)", async (name) => {
  await refuses("unsafe-entry", async (fixture) => {
    const { lease, base } = fixture;
    const entry = { mode: "100644", name, oid: await blob(lease, "x\n") };
    return await writeBack(fixture, await commit(lease, await rawTree(lease, [entry]), base));
  });
});

// Kills: accepting an absolute link, one that climbs out of the root, or one that reaches Git metadata.
test.each([
  "/etc/passwd",
  "..",
  "../../outside",
  "missing/../../../outside",
  ".git/config",
  "../.GIT/hooks",
  "a\\b",
  "link",
])("refuses the link target %j", async (target) => {
  await refuses("unsafe-entry", async (fixture) => {
    const depth = target === ".." ? ["link"] : ["dir", "link"];
    return await writeBack(fixture, await commitFile(fixture, depth, target, "120000"));
  });
});

// Kills: judging each link by its text alone, so a chain through an inner link climbs out of the root.
test("refuses a link that escapes through another link", async () => {
  await refuses("unsafe-entry", async (fixture) => {
    const { lease, base } = fixture;
    const inner = await rawTree(lease, [
      { mode: "120000", name: "up", oid: await blob(lease, "..") },
    ]);
    const root = await rawTree(lease, [
      { mode: "40000", name: "a", oid: inner },
      { mode: "120000", name: "out", oid: await blob(lease, "a/up/../outside") },
    ]);
    return await writeBack(fixture, await commit(lease, root, base));
  });
});

// Kills: checking a repeated subtree's links only where it first appears, at a depth that hides the escape.
test("refuses a link that escapes from only one of its places", async () => {
  await refuses("unsafe-entry", async (fixture) => {
    const { lease, base } = fixture;
    const shared = await rawTree(lease, [
      { mode: "120000", name: "up", oid: await blob(lease, "../../file") },
    ]);
    const deep = await rawTree(lease, [{ mode: "40000", name: "shared", oid: shared }]);
    const root = await rawTree(lease, [
      { mode: "40000", name: "a", oid: deep },
      { mode: "40000", name: "b", oid: shared },
    ]);
    return await writeBack(fixture, await commit(lease, root, base));
  });
});

// Kills: treating a tree already expanded as a subdirectory as if its links had been checked at the root.
test("refuses a root whose link was safe one directory down in an earlier commit", async () => {
  await refuses("unsafe-entry", async (fixture) => {
    const { lease, base } = fixture;
    const shared = await rawTree(lease, [
      { mode: "120000", name: "up", oid: await blob(lease, "../outside") },
    ]);
    const nested = await rawTree(lease, [{ mode: "40000", name: "d", oid: shared }]);
    // The later date makes Git list the nested commit before the head that exposes the link.
    const parent = await commit(lease, nested, base);
    const early = { GIT_AUTHOR_DATE: "@1 +0000", GIT_COMMITTER_DATE: "@1 +0000" };
    const args = ["commit-tree", shared, "-p", parent, "-m", "work"];
    const head = (await gitBytes(lease, args, undefined, early)).toString().trim();
    return await writeBack(fixture, head);
  });
});

// Kills: resolving link components by exact name only, which a case-insensitive checkout does not do.
test.each([
  ["a", "A/up/../outside"],
  ["a", "a/UP/../outside"],
  ["caf\u00e9", "cafe\u0301/up/../outside"],
  ["s", "\u017f/up/../outside"],
  ["stra\u00dfe", "STRASSE/up/../outside"],
  ["a", "a\u200c/up/../outside"],
])("refuses a link into the directory %j spelled as %j", async (directory, target) => {
  await refuses("unsafe-entry", async (fixture) => {
    const { lease, base } = fixture;
    const inner = await rawTree(lease, [
      { mode: "120000", name: "up", oid: await blob(lease, "..") },
    ]);
    const entries = [
      { mode: "120000", name: "out", oid: await blob(lease, target) },
      { mode: "40000", name: directory, oid: inner },
    ];
    entries.sort((left, right) => (left.name < right.name ? -1 : 1));
    return await writeBack(fixture, await commit(lease, await rawTree(lease, entries), base));
  });
});

// Kills: walking one of two directories that a case-insensitive checkout merges into one.
test("refuses a link through directories that differ only in case", async () => {
  await refuses("unsafe-entry", async (fixture) => {
    const { lease, base } = fixture;
    const hidden = await rawTree(lease, [
      { mode: "120000", name: "up", oid: await blob(lease, "..") },
    ]);
    const link = await rawTree(lease, [
      { mode: "120000", name: "out", oid: await blob(lease, "up/../outside") },
    ]);
    const root = await rawTree(lease, [
      { mode: "40000", name: "A", oid: hidden },
      { mode: "40000", name: "a", oid: link },
    ]);
    return await writeBack(fixture, await commit(lease, root, base));
  });
});

// Kills: importing a small bundle whose repeated subtrees expand past any checkout.
test("refuses a tree that expands without bound", async () => {
  await refuses("oversized", async (fixture) => {
    const { lease, base } = fixture;
    let entry = { mode: "100644", oid: await blob(lease, "") };
    for (let level = 0; level < 8; level += 1) {
      const names = Array.from({ length: 10 }, (_, index) => ({ ...entry, name: String(index) }));
      entry = { mode: "40000", oid: await rawTree(lease, names) };
    }
    return await writeBack(fixture, await commit(lease, entry.oid, base));
  });
});

// Kills: resolving links without a total work bound, which a repeated subtree of long links multiplies.
test("refuses links whose resolution costs without bound", async () => {
  await refuses("oversized", async (fixture) => {
    const { lease, base } = fixture;
    let entry = { mode: "120000", oid: await blob(lease, "./".repeat(1000) + "0") };
    for (let level = 0; level < 4; level += 1) {
      const names = Array.from({ length: 9 }, (_, index) => ({
        ...entry,
        name: String(index + 1),
      }));
      entry = { mode: "40000", oid: await rawTree(lease, names) };
    }
    return await writeBack(fixture, await commit(lease, entry.oid, base));
  });
});

// Kills: skipping the filename deny-list for a file at the root or below it.
test.each([
  [[".env"]],
  [["config", ".Env.local"]],
  [["keys", "id_ed25519"]],
  [["server.pem"]],
  [["credential\u017f"]],
  [[".env."]],
  [[".netrc "]],
  [[".pgpass. ."]],
  [[".npmrc::$DATA"]],
  [[".Netrc:stream"]],
  [["server.pem."]],
  [["server.pem "]],
  [["server.PEM::$DATA"]],
  [["server.pem ::$DATA"]],
  [["server.p\u200cem. "]],
  [["backup:server.pem"]],
])("refuses the credential filename %j", async (path) => {
  await refuses("denied-path", async (fixture) => {
    return await writeBack(fixture, await commitFile(fixture, path));
  });
});

// Kills: widening the credential filename check to look-alikes, or refusing any name with a colon or a trailing dot.
test("accepts ordinary filenames beside the credential spellings", async () => {
  await inTemp(async (dir) => {
    const fixture = await repositories(dir);
    const { lease, base } = fixture;
    const oid = await blob(lease, "x\n");
    const names = [
      ".netrc-notes",
      ":pem",
      "a:b",
      "env",
      "netrc.",
      "notes. ",
      "pem ",
      "server.pem.md",
      "server.pem.md. ",
      "server.pem.md::$DATA",
    ];
    const entries = names.map((name) => ({ mode: "100644", name, oid }));
    const head = await commit(lease, await rawTree(lease, entries), base);
    expect(await writeBack(fixture, head)).toMatchObject({ outcome: "applied", head });
  });
});

// Kills: skipping the content scan of files, links or commit messages.
test.each(["file", "link", "message"])("refuses credential content in a %s", async (place) => {
  await refuses("secret-content", async (fixture) => {
    const { lease, base } = fixture;
    const secret = "ghp" + "_" + "a1B2".repeat(9);
    if (place === "message") {
      const tree = await git(lease, "rev-parse", "HEAD^{tree}");
      const head = await git(lease, "commit-tree", tree, "-p", base, "-m", `use ${secret}`);
      return await writeBack(fixture, head);
    }
    const mode = place === "link" ? "120000" : "100644";
    return await writeBack(fixture, await commitFile(fixture, ["notes"], secret, mode));
  });
});

// Kills: scanning content as a string, where a long label run makes the private-key pattern give up.
test("refuses a private key after a very long label", async () => {
  await refuses("secret-content", async (fixture) => {
    const begin = "-----BEGIN ";
    const key = begin + "RSA PRIVATE" + " KEY-----\n";
    const content = begin + "A".repeat(10_000_000) + "\n" + key;
    return await writeBack(fixture, await commitFile(fixture, ["notes"], content));
  });
});

// Kills: using a lease id that leaves, nests in or breaks the quarantine namespace, or that the contract refuses.
test.each([
  "",
  "../../heads/main",
  "a/b",
  "a..b",
  ".hidden",
  "trailing.",
  "x.lock",
  "a b",
  "a~1",
  "a^",
  "a:b",
  "a?",
  "a*",
  "a[",
  "a\\b",
  "a@{1}",
  "a\nb",
  "\u00e9",
  "a".repeat(129),
])("refuses the lease id %j", async (leaseId) => {
  await refuses("lease-id", async (fixture) => {
    const head = await goodCommit(fixture);
    const body = await bundle(fixture, head);
    const reply = bundleReply(fixture.base, head, body.byteLength);
    return await apply(fixture.client, reply, body, leaseId);
  });
});

// Kills: importing objects before the header, base and lease id checks have passed.
test("a refused header leaves the object store alone", async () => {
  await inTemp(async (dir) => {
    const fixture = await repositories(dir);
    const { client, base } = fixture;
    const head = await goodCommit(fixture);
    const body = await bundle(fixture, head, ["refs/heads/main"]);
    const before = await objectFiles(client);
    await apply(client, bundleReply(base, head, body.byteLength), body);
    expect(await objectFiles(client)).toEqual(before);
  });
});
