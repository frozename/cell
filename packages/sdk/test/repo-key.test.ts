import { AcquireRequestSchema, hasNoCredentialContent } from "@cell/contract";
import { expect, test } from "bun:test";

import { deriveRepoKey, normalizeRemote, type RepoKeyExec, repoKeyFrom } from "../src/repo-key.js";

const ORIGIN = "https://example.com/team/project.git";
const ROOT = "a".repeat(40);
const OTHER_ROOT = "b".repeat(40);

type GitReply = { exitCode: number; stdout: string };

type GitState = {
  readonly remotes?: readonly string[];
  readonly urls?: Readonly<Record<string, string>>;
  readonly roots?: readonly string[];
  readonly shallow?: string;
  readonly failures?: readonly string[];
};

function lines(items: readonly string[]): string {
  return items.length === 0 ? "" : `${items.join("\n")}\n`;
}

function configUrl(state: GitState, rest: readonly string[]): GitReply {
  const key = rest[1];
  const name =
    rest[0] === "--get" &&
    typeof key === "string" &&
    key.startsWith("remote.") &&
    key.endsWith(".url")
      ? key.slice("remote.".length, -".url".length)
      : undefined;
  const url = name === undefined ? undefined : state.urls?.[name];
  return url === undefined ? { exitCode: 1, stdout: "" } : { exitCode: 0, stdout: `${url}\n` };
}

function fakeGit(state: GitState): { exec: RepoKeyExec; calls: string[][] } {
  const calls: string[][] = [];
  const exec: RepoKeyExec = (args) => {
    calls.push([...args]);
    const joined = args.join(" ");
    if ((state.failures ?? []).some((prefix) => joined.startsWith(prefix))) {
      return Promise.resolve({ exitCode: 128, stdout: "" });
    }
    const [command, ...rest] = args;
    if (command === "remote" && rest.length === 0) {
      return Promise.resolve({ exitCode: 0, stdout: lines(state.remotes ?? []) });
    }
    if (command === "config") return Promise.resolve(configUrl(state, rest));
    if (command === "rev-list") {
      return Promise.resolve({ exitCode: 0, stdout: lines(state.roots ?? []) });
    }
    if (command === "rev-parse") {
      return Promise.resolve({ exitCode: 0, stdout: `${state.shallow ?? "false"}\n` });
    }
    return Promise.resolve({ exitCode: 1, stdout: "" });
  };
  return { exec, calls };
}

function healthy(overrides: GitState = {}): { exec: RepoKeyExec; calls: string[][] } {
  return fakeGit({ remotes: ["origin"], urls: { origin: ORIGIN }, roots: [ROOT], ...overrides });
}

function normalized(url: string): string {
  const value = normalizeRemote(url);
  if (value === undefined) throw new Error("Expected a parseable remote");
  return value;
}

function expectRepoKey(key: string | undefined): string {
  expect(key).toMatch(/^r1-[0-9a-f]{64}$/);
  if (key === undefined) throw new Error("Expected a repo key");
  expect(hasNoCredentialContent(key)).toBe(true);
  expect(AcquireRequestSchema.shape.requirements.shape.repoKey.parse(key)).toBe(key);
  return key;
}

// Kills: keying sandbox reuse on the checkout path or host instead of the remote and root commit.
test("the same remote and root commit give the same key for different checkouts", async () => {
  const first = healthy();
  const second = healthy();
  const key = expectRepoKey(await deriveRepoKey(first.exec));
  expect(await deriveRepoKey(second.exec)).toBe(key);
  expect(first.calls).toHaveLength(4);
});

// Kills: hashing the remote spelling instead of its normalized host and path, so credentials or equivalent URLs change the key.
test("equivalent remote spellings give one key and credentials never leak", async () => {
  const token = "ghp_" + "a".repeat(36);
  const clean = expectRepoKey(await deriveRepoKey(healthy().exec));
  for (const url of [
    "https://user:pass@example.com/team/project",
    `https://user:${token}@example.com/team/project.git`,
    "ssh://user@example.com/team/project.git",
    "ssh://user:pass@example.com:22/team/project.git",
    "git@example.com:team/project.git",
  ]) {
    const key = expectRepoKey(await deriveRepoKey(healthy({ urls: { origin: url } }).exec));
    expect(key).toBe(clean);
    expect(key).not.toContain(token);
    expect(key).not.toContain("pass");
  }
});

// Kills: letting a fork's rewritten history share the upstream repository key.
test("a different root commit gives a different key", async () => {
  const upstream = expectRepoKey(await deriveRepoKey(healthy({ roots: [ROOT] }).exec));
  const fork = expectRepoKey(await deriveRepoKey(healthy({ roots: [OTHER_ROOT] }).exec));
  expect(fork).not.toBe(upstream);
});

// Kills: sending reuse keys for repositories without remotes or with ambiguous remotes.
test("omits the key when there is no remote or the remotes are ambiguous", async () => {
  const none = healthy({ remotes: [] });
  expect(await deriveRepoKey(none.exec)).toBeUndefined();
  expect(none.calls).toEqual([["remote"]]);
  const ambiguous = healthy({ remotes: ["upstream", "fork"] });
  expect(await deriveRepoKey(ambiguous.exec)).toBeUndefined();
  expect(ambiguous.calls).toEqual([["remote"]]);
});

// Kills: consulting a non-origin remote when origin exists, or requiring origin when a sole remote exists.
test("selects origin among several remotes and the sole remote otherwise", async () => {
  const withOrigin = healthy({
    remotes: ["upstream", "origin"],
    urls: { origin: ORIGIN, upstream: "https://example.org/team/other.git" },
  });
  expect(await deriveRepoKey(withOrigin.exec)).toBe(repoKeyFrom(normalized(ORIGIN), ROOT));
  expect(withOrigin.calls).toContainEqual(["config", "--get", "remote.origin.url"]);
  expect(withOrigin.calls).not.toContainEqual(["config", "--get", "remote.upstream.url"]);
  const sole = healthy({
    remotes: ["upstream"],
    urls: { upstream: "https://example.org/team/other.git" },
  });
  expect(await deriveRepoKey(sole.exec)).toBe(
    repoKeyFrom(normalized("https://example.org/team/other.git"), ROOT),
  );
});

// Kills: keying on local-path or file remotes, or on shallow, empty or failing repositories.
test("omits the key for local, file, shallow, empty or failing repositories", async () => {
  for (const url of ["/srv/git/repo.git", "file:///srv/git/repo.git", "relative/path"]) {
    expect(await deriveRepoKey(healthy({ urls: { origin: url } }).exec)).toBeUndefined();
  }
  expect(await deriveRepoKey(healthy({ shallow: "true" }).exec)).toBeUndefined();
  expect(await deriveRepoKey(healthy({ failures: ["rev-list"] }).exec)).toBeUndefined();
  expect(await deriveRepoKey(healthy({ failures: ["remote"] }).exec)).toBeUndefined();
  expect(await deriveRepoKey(healthy({ failures: ["rev-parse"] }).exec)).toBeUndefined();
  const failing: RepoKeyExec = () => Promise.reject(new Error("spawn failed"));
  expect(await deriveRepoKey(failing)).toBeUndefined();
});

// Kills: hashing commits in output order or letting merged histories pick different roots.
test("merged histories use the lexicographically smallest root commit", async () => {
  const roots = ["f".repeat(40), "0".repeat(40), "1".repeat(40)];
  const expected = repoKeyFrom(normalized(ORIGIN), "0".repeat(40));
  expect(await deriveRepoKey(healthy({ roots }).exec)).toBe(expected);
  expect(await deriveRepoKey(healthy({ roots: [...roots].reverse() }).exec)).toBe(expected);
});

// Kills: consulting git when client.json already pins a repoKey.
test("an explicit repoKey wins without running git", async () => {
  const { exec, calls } = healthy();
  expect(await deriveRepoKey(exec, "pinned")).toBe("pinned");
  expect(calls).toEqual([]);
});

// Kills: producing unstable or contract-invalid keys.
test("derivation is deterministic and emits a contract-shaped key", async () => {
  const { exec } = healthy();
  const first = expectRepoKey(await deriveRepoKey(exec));
  const second = expectRepoKey(await deriveRepoKey(exec));
  expect(second).toBe(first);
});

// Kills: treating equivalent remote spellings as distinct repositories.
test("normalizeRemote unifies equivalent remote spellings", () => {
  const expected = "example.com/team/project";
  for (const url of [
    "https://example.com/team/project",
    "https://example.com/team/project.git",
    "https://example.com/team/project/",
    "HTTPS://EXAMPLE.COM/team/project",
    "https://example.com:443/team/project",
    "http://example.com:80/team/project",
    "git://example.com:9418/team/project",
    "ssh://git@example.com/team/project.git",
    "ssh://git@example.com:22/team/project.git",
    "git@example.com:team/project.git",
    "git@example.com:team/project",
    "git@example.com:/team/project.git",
    "git@example.com:~/team/project.git",
    "GIT@EXAMPLE.COM:team/project.git",
  ]) {
    expect(normalizeRemote(url)).toBe(expected);
  }
});

// Kills: keeping some of the slashes that end a remote path, removing others, or doing so in work
// that grows with the square of a run, which passes the time a test has.
test("normalizeRemote removes every slash that ends a path", () => {
  const run = "/".repeat(120_000);
  for (const slashes of ["", "/", "//", run]) {
    expect(normalizeRemote(`git@example.com:team/project${slashes}`)).toBe(
      "example.com/team/project",
    );
    expect(normalizeRemote(`git@example.com:team/project${slashes}.git${slashes}`)).toBe(
      "example.com/team/project",
    );
  }
  expect(normalizeRemote(`git@example.com:team${run}project`)).toBe(
    `example.com/team${run}project`,
  );
  expect(normalizeRemote(`git@example.com:${run}`)).toBeUndefined();
});

// Kills: collapsing distinct ports or path case into one repository key.
test("normalizeRemote keeps non-default ports and path case distinct", () => {
  expect(normalizeRemote("https://example.com:8443/team/project")).toBe(
    "example.com:8443/team/project",
  );
  expect(normalizeRemote("ssh://example.com:2222/team/project")).toBe(
    "example.com:2222/team/project",
  );
  expect(normalizeRemote("https://example.com/Team/Project")).toBe("example.com/Team/Project");
});

// Kills: keying on local filesystem paths, file URLs or empty remote parts.
test("normalizeRemote rejects local paths, file URLs and empty remote parts", () => {
  for (const url of [
    "/srv/git/repo.git",
    "./repo",
    "../repo",
    "file:///srv/git/repo.git",
    "file://host/share/repo.git",
    "https://example.com",
    "https://example.com/",
    "ssh://example.com",
    "git@example.com:",
    "https://",
  ]) {
    expect(normalizeRemote(url)).toBeUndefined();
  }
});
