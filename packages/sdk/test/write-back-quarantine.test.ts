import { SyncOutResponseSchema, type WriteBackRefusal } from "@cell/contract";
import { expect, test } from "bun:test";
import { chmod, mkdir, rm, stat, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { inTemp } from "./concrete-fixtures.js";
import {
  apply,
  blob,
  bundle,
  bundleReply,
  clientFiles,
  clientState,
  commit,
  git,
  objectFiles,
  rawTree,
  REF,
  repositories,
  writeBack,
} from "./write-back-fixtures.js";

const hooks = [
  "reference-transaction",
  "post-index-change",
  "post-checkout",
  "post-commit",
  "post-merge",
  "post-rewrite",
  "pre-auto-gc",
  "update",
  "post-update",
  "fsmonitor",
];

async function plantHooks(client: string, marker: string): Promise<void> {
  const dir = join(client, ".git", "planted");
  await mkdir(dir);
  for (const hook of hooks) {
    await writeFile(join(dir, hook), `#!/bin/sh\n: > '${marker}'\n`);
    await chmod(join(dir, hook), 0o755);
  }
  await git(client, "config", "core.hooksPath", dir);
  await git(client, "config", "core.fsmonitor", join(dir, "fsmonitor"));
  await git(client, "config", "core.logAllRefUpdates", "always");
}

async function exists(path: string): Promise<boolean> {
  return await stat(path).then(
    () => true,
    () => false,
  );
}

async function leaseWork(lease: string): Promise<string> {
  await mkdir(join(lease, "src"));
  await writeFile(join(lease, "src", "new.ts"), "export {};\n");
  await symlink("../file", join(lease, "src", "link"));
  await git(lease, "add", ".");
  await git(lease, "commit", "-qm", "first");
  await writeFile(join(lease, "file"), "changed in the lease\n");
  await git(lease, "commit", "-qam", "second");
  return await git(lease, "rev-parse", "HEAD");
}

// Kills: updating HEAD, a branch, a tag, the index, a reflog, FETCH_HEAD or the work tree, or running a hook or fsmonitor.
test("a bundle lands only as the new quarantine ref", async () => {
  await inTemp(async (dir) => {
    const fixture = await repositories(dir);
    const { client, lease, base } = fixture;
    await git(client, "tag", "v1");
    await writeFile(join(client, "staged"), "staged\n");
    await git(client, "add", "staged");
    await writeFile(join(client, "file"), "edited, not staged\n");
    await writeFile(join(client, "untracked"), "untracked\n");
    const head = await leaseWork(lease);
    await git(lease, "tag", "-a", "-m", "tag", "lease-tag", head);
    const body = await bundle(fixture, head);

    const marker = join(dir, "hook-ran");
    await plantHooks(client, marker);
    await git(client, "update-ref", "refs/control", base);
    expect(await exists(marker)).toBe(true);
    await git(client, "update-ref", "-d", "refs/control");
    const state = await clientState(client);
    await rm(marker);
    const files = await clientFiles(client);

    const result = await apply(client, bundleReply(base, head, body.byteLength), body);

    expect(result).toEqual({ outcome: "applied", ref: REF, head });
    expect(await exists(marker)).toBe(false);
    const { [`.git/${REF}`]: created, ...unchanged } = await clientFiles(client);
    expect(created).toBeDefined();
    expect(unchanged).toEqual(files);
    const after = await clientState(client);
    const refs = [...(state["refs"] ?? "").split("\n"), `${REF} ${head}`].sort();
    expect({ ...after, refs: after["refs"]?.split("\n").sort() }).toEqual({ ...state, refs });
    expect(await git(client, "show", `${REF}:file`)).toBe("changed in the lease");
    await git(client, "fsck", "--strict", "--connectivity-only", REF);
  });
});

// Kills: assuming SHA-1 object names, or a v2 bundle header, when the client repository uses SHA-256.
test("applies a bundle of a SHA-256 repository", async () => {
  await inTemp(async (dir) => {
    const fixture = await repositories(dir, "sha256");
    const head = await leaseWork(fixture.lease);
    expect(head).toHaveLength(64);
    expect(await writeBack(fixture, head)).toEqual({ outcome: "applied", ref: REF, head });
    expect(await git(fixture.client, "rev-parse", REF)).toBe(head);
  });
});

// Kills: placing the private pack file or the ref by assuming that `.git` is a directory.
test("applies to a linked work tree", async () => {
  await inTemp(async (dir) => {
    const fixture = await repositories(dir);
    const linked = join(dir, "linked");
    await git(fixture.client, "worktree", "add", "-q", linked);
    const head = await leaseWork(fixture.lease);
    expect(await writeBack({ ...fixture, client: linked }, head)).toMatchObject({ head });
    expect(await git(fixture.client, "rev-parse", REF)).toBe(head);
    expect(await git(linked, "status", "--porcelain")).toBe("");
  });
});

// Kills: moving a quarantine ref that a previous write-back of the lease created.
test("never replaces an existing quarantine ref", async () => {
  await inTemp(async (dir) => {
    const fixture = await repositories(dir);
    const { client, lease, base } = fixture;
    await git(client, "update-ref", REF, base);
    const head = await leaseWork(lease);
    expect(await writeBack(fixture, head)).toEqual({ outcome: "rejected", reason: "ref-exists" });
    expect(await git(client, "rev-parse", REF)).toBe(base);
  });
});

// Kills: following a symbolic ref planted at the quarantine name and creating the branch it names.
test("never writes through a symbolic quarantine ref", async () => {
  await inTemp(async (dir) => {
    const fixture = await repositories(dir);
    const { client, lease } = fixture;
    await git(client, "symbolic-ref", REF, "refs/heads/victim");
    const result = await writeBack(fixture, await leaseWork(lease));
    expect(result).toEqual({ outcome: "rejected", reason: "ref-exists" });
    expect(await git(client, "for-each-ref", "refs/heads", "--format=%(refname)")).toBe(
      "refs/heads/main",
    );
  });
});

// Kills: refusing a link that stays inside the tree, one that goes through another link, or a dangling one.
test("accepts links that resolve inside the tree", async () => {
  await inTemp(async (dir) => {
    const fixture = await repositories(dir);
    const { lease, base } = fixture;
    const file = { mode: "100644", name: "file", oid: await blob(lease, "x\n") };
    const inner = await rawTree(lease, [
      file,
      { mode: "120000", name: "up", oid: await blob(lease, "../..") },
    ]);
    const outer = await rawTree(lease, [{ mode: "40000", name: "inner", oid: inner }]);
    const root = await rawTree(lease, [
      { mode: "120000", name: "a", oid: await blob(lease, "outer/inner/up/outer/inner/file") },
      { mode: "120000", name: "b", oid: await blob(lease, "missing/later") },
      { mode: "40000", name: "outer", oid: outer },
    ]);
    const head = await commit(lease, root, base);
    expect(await writeBack(fixture, head)).toMatchObject({ outcome: "applied", head });
  });
});

// Kills: refusing files that differ only in case, which cannot change where a link leads.
test("accepts files that differ only in case beside a link", async () => {
  await inTemp(async (dir) => {
    const fixture = await repositories(dir);
    const { lease, base } = fixture;
    const oid = await blob(lease, "x\n");
    const root = await rawTree(lease, [
      { mode: "100644", name: "Mark.h", oid },
      { mode: "120000", name: "link", oid: await blob(lease, "Mark.h") },
      { mode: "100644", name: "mark.h", oid },
    ]);
    const head = await commit(lease, root, base);
    expect(await writeBack(fixture, head)).toMatchObject({ outcome: "applied", head });
  });
});

// Kills: importing or creating anything for a reply that carries no write-back, or hiding the node's refusals.
test("none and refused write nothing", async () => {
  await inTemp(async (dir) => {
    const { client, base } = await repositories(dir);
    const files = await clientFiles(client);
    const objects = await objectFiles(client);
    const refused: WriteBackRefusal[] = [
      { path: "a/.env", reason: "denied-path" },
      { reason: "secret-content" },
    ];
    const none = SyncOutResponseSchema.parse({ format: "none", base, bytes: 0 });
    const refusal = SyncOutResponseSchema.parse({ format: "refused", base, bytes: 0, refused });
    expect(await apply(client, none, new Uint8Array())).toEqual({ outcome: "none" });
    expect(await apply(client, refusal, new Uint8Array())).toEqual({ outcome: "refused", refused });
    expect(await clientFiles(client)).toEqual(files);
    expect(await objectFiles(client)).toEqual(objects);
  });
});

// Kills: treating a scratch patch as applied, or ignoring body bytes after a reply that has none.
test("rejects a patch reply and an unexpected body", async () => {
  await inTemp(async (dir) => {
    const { client, base } = await repositories(dir);
    const patch = SyncOutResponseSchema.parse({ format: "git-patch", base, bytes: 1 });
    const none = SyncOutResponseSchema.parse({ format: "none", base, bytes: 0 });
    expect(await apply(client, patch, new Uint8Array(1))).toEqual({
      outcome: "rejected",
      reason: "unsupported-format",
    });
    expect(await apply(client, none, new Uint8Array(1))).toEqual({
      outcome: "rejected",
      reason: "body-length",
    });
  });
});
