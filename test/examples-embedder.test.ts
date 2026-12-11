import type { ControlCredentialVerifier, NodeServiceDependencies } from "@cell/node";

import { expect, test } from "bun:test";
import { generateKeyPairSync, sign } from "node:crypto";
import {
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { demoFileSystem } from "../examples/embedder/client-fs.js";
import { issueDemoCredential } from "../examples/embedder/credentials.js";

function issuedCredential(): {
  decodeCredential: NodeServiceDependencies["decodeCredential"];
  verifier: ControlCredentialVerifier;
  input: Parameters<ControlCredentialVerifier["verify"]>[0];
} {
  const { bearer, nodeCredentials } = issueDemoCredential();
  const { controlKeys, decodeCredential, verifier } = nodeCredentials;
  const [key] = controlKeys;
  const decoded = decodeCredential(bearer);
  if (key === undefined || decoded === undefined) throw new Error("Expected an issued credential");
  return {
    decodeCredential,
    verifier,
    input: { ...decoded, credential: bearer, issuer: key.issuer, algorithm: key.algorithm },
  };
}

async function withTempRoot(use: (root: string) => Promise<void>): Promise<void> {
  const root = await mkdtemp(join(await realpath(tmpdir()), "cell-embedder-test-"));
  try {
    await use(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

async function outcome(promise: Promise<unknown>): Promise<unknown> {
  return await promise.catch((error: unknown) => error);
}

// Kills: returning undefined for every bearer, including a correctly signed one.
test("verifies an issued bearer and returns the signed claims bytes", async () => {
  const { verifier, input } = issuedCredential();
  expect(await verifier.verify(input)).toEqual(input.claimsBytes);
});

// Kills: accept-any-signature, even when the claims bytes and key metadata match.
test("rejects a signature from a second Ed25519 key", async () => {
  const { verifier, input } = issuedCredential();
  const { privateKey } = generateKeyPairSync("ed25519");
  const signature = sign(null, input.claimsBytes, privateKey).toString("base64url");
  const credential = `${Buffer.from(input.claimsBytes).toString("base64url")}.${signature}`;
  expect(await verifier.verify({ ...input, credential })).toBeUndefined();
});

// Kills: accepting changed claims bytes with the original signature.
test("rejects a tampered client claim even when the supplied bytes match the bearer", async () => {
  const { verifier, input } = issuedCredential();
  const claimsBytes = Buffer.from(
    Buffer.from(input.claimsBytes).toString("utf8").replace("demo-client", "other-client"),
  );
  const [, signature] = input.credential.split(".");
  if (signature === undefined) throw new Error("Expected an issued signature");
  expect(claimsBytes).not.toEqual(input.claimsBytes);
  const credential = `${claimsBytes.toString("base64url")}.${signature}`;
  expect(await verifier.verify({ ...input, claimsBytes, credential })).toBeUndefined();
});

// Kills: ignore-key-id for an otherwise valid issued bearer.
test("rejects the wrong key ID", async () => {
  const { verifier, input } = issuedCredential();
  expect(await verifier.verify({ ...input, keyId: "other-key" })).toBeUndefined();
});

// Kills: accepting a padded base64url segment that decodes to the original signature.
test("rejects a bearer with a padded signature segment", async () => {
  const { decodeCredential, verifier, input } = issuedCredential();
  const credential = `${input.credential}==`;
  expect(decodeCredential(credential)).toBeUndefined();
  expect(await verifier.verify({ ...input, credential })).toBeUndefined();
});

// Kills: parsing the first two segments while ignoring a third segment.
test("rejects a three-part bearer", async () => {
  const { decodeCredential, verifier, input } = issuedCredential();
  const credential = `${input.credential}.extra`;
  expect(decodeCredential(credential)).toBeUndefined();
  expect(await verifier.verify({ ...input, credential })).toBeUndefined();
});

// Kills: allow-dotdot when normalizing the path would otherwise leave it inside the root.
test("rejects a parent component even if the normalized path stays inside the root", async () => {
  await withTempRoot(async (root) => {
    await mkdir(join(root, "nested"));
    await writeFile(join(root, "entry"), "contents");
    const fs = demoFileSystem(new Set([root]));
    expect(await outcome(fs.readFile(root, "nested/../entry"))).toMatchObject({
      message: "Expected a relative demo path",
    });
  });
});

// Kills: accepting an absolute input instead of requiring a root-relative path.
test("rejects an absolute path to an entry under the allowed root", async () => {
  await withTempRoot(async (root) => {
    const path = join(root, "entry");
    await writeFile(path, "contents");
    const fs = demoFileSystem(new Set([root]));
    expect(await outcome(fs.readFile(root, path))).toMatchObject({
      message: "Expected a relative demo path",
    });
  });
});

// Kills: unknown-root, permitting an unlisted absolute root that exists on disk.
test("rejects an unknown root", async () => {
  await withTempRoot(async (root) => {
    const allowed = join(root, "allowed");
    await mkdir(allowed);
    await writeFile(join(root, "entry"), "contents");
    const fs = demoFileSystem(new Set([allowed]));
    expect(await outcome(fs.readFile(root, "entry"))).toMatchObject({
      message: "Unknown demo filesystem root",
    });
  });
});

// Kills: accepting a listed root without checking its canonical path.
test("rejects a listed root under a symlinked parent", async () => {
  await withTempRoot(async (root) => {
    const parent = join(root, "parent");
    const alias = join(root, "alias");
    await mkdir(join(parent, "worktree"), { recursive: true });
    await writeFile(join(parent, "worktree", "entry"), "contents");
    await symlink(parent, alias);
    const nonCanonical = join(alias, "worktree");
    const fs = demoFileSystem(new Set([nonCanonical]));
    expect(await outcome(fs.readFile(nonCanonical, "entry"))).toMatchObject({
      message: "Non-canonical demo filesystem root",
    });
  });
});

// Kills: resolving a symlink as an intermediate directory when reading a file.
test("readFile rejects an intermediate directory symlink", async () => {
  await withTempRoot(async (root) => {
    const target = join(root, "target");
    await mkdir(target);
    await writeFile(join(target, "entry"), "contents");
    await symlink(target, join(root, "alias"));
    const fs = demoFileSystem(new Set([root]));
    expect(await outcome(fs.readFile(root, "alias/entry"))).toMatchObject({
      message: "Expected a demo directory",
    });
  });
});

// Kills: opening the final file without O_NOFOLLOW.
test("readFile rejects a final symlink to a regular file", async () => {
  await withTempRoot(async (root) => {
    await writeFile(join(root, "entry"), "contents");
    await symlink("entry", join(root, "alias"));
    const fs = demoFileSystem(new Set([root]));
    expect(await fs.readFile(root, "entry")).toEqual(Buffer.from("contents"));
    expect(await outcome(fs.readFile(root, "alias"))).toBeInstanceOf(Error);
  });
});

// Kills: using stat instead of lstat on a final symlink.
test("lstat reports the final symlink rather than its target", async () => {
  await withTempRoot(async (root) => {
    await writeFile(join(root, "entry"), "contents");
    await symlink("entry", join(root, "alias"));
    const fs = demoFileSystem(new Set([root]));
    expect((await fs.lstat(root, "alias"))?.type).toBe("symlink");
  });
});

// Kills: creating a transfer file with broader permissions or leaving it behind on success.
test("withPrivateFile provides a mode 0600 file and removes it after use", async () => {
  await withTempRoot(async (root) => {
    const fs = demoFileSystem(new Set([root]));
    const contents = Buffer.from("transfer contents");
    const path = await fs.withPrivateFile(root, contents, async (file) => {
      expect((await lstat(file)).mode & 0o777).toBe(0o600);
      expect(await readFile(file)).toEqual(contents);
      return file;
    });
    expect(await outcome(lstat(path))).toMatchObject({ code: "ENOENT" });
    expect(await readdir(root)).toEqual([]);
  });
});

// Kills: moving cleanup after the callback so a rejection leaves the private file behind.
test("withPrivateFile removes the transfer file even if use throws", async () => {
  await withTempRoot(async (root) => {
    const fs = demoFileSystem(new Set([root]));
    const failure = new Error("Use failed");
    const transfer = fs.withPrivateFile(root, Buffer.from("transfer contents"), async (file) => {
      expect((await lstat(file)).mode & 0o777).toBe(0o600);
      throw failure;
    });
    expect(await outcome(transfer)).toBe(failure);
    expect(await readdir(root)).toEqual([]);
  });
});
