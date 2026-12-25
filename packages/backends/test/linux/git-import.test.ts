import { afterAll, beforeAll, expect, test } from "bun:test";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  GIT_IMPORT_ENVIRONMENT,
  GIT_IMPORT_SCRIPT,
  GitBundleImporter,
  gitImportArgv,
} from "#linux-git-import";

import { buildCorpus, buildRoundTrip, type CorpusCase, type RoundTrip } from "./git-corpus.js";
import { type FakePodman, fakePodman, FixtureRepo, type Format } from "./git-fixture.js";

const image = `localhost/cell-linux-sandbox@sha256:${"e".repeat(64)}`;
const formats: readonly Format[] = ["sha1", "sha256"];

let root = "";
let podman: FakePodman;
const corpora = new Map<Format, CorpusCase[]>();
const trips = new Map<Format, RoundTrip>();

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "cell-git-import-"));
  podman = await fakePodman(root);
  for (const format of formats) {
    const repo = await FixtureRepo.create(root, format);
    corpora.set(format, await buildCorpus(repo));
    trips.set(format, await buildRoundTrip(repo));
  }
}, 60_000);

afterAll(async () => {
  await rm(root, { recursive: true, force: true });
});

function importer(limits?: CorpusCase["limits"]): GitBundleImporter {
  return new GitBundleImporter({ podman: [podman.path], podmanEnv: {}, image, limits });
}

// Kills: any refusal the importer drops, so a malicious bundle in the corpus would be imported.
test.each(formats)(
  "every %s corpus bundle is refused",
  async (format) => {
    const corpus = corpora.get(format) ?? [];
    expect(corpus.length).toBeGreaterThanOrEqual(70);
    const results = [];
    for (const item of corpus)
      results.push({ item, result: await importer(item.limits).import(item.head, item.body) });
    const accepted = results.filter(({ result }) => result.ok).map(({ item }) => item.name);
    const wrongReason = results
      .map(({ item, result }) => ({ item, reason: result.ok ? "accepted" : result.reason }))
      .filter(({ item, reason }) => reason === "unavailable" || (item.reason ?? reason) !== reason)
      .map(({ item, reason }) => `${item.name}: ${reason}`);
    expect(accepted).toEqual([]);
    expect(wrongReason).toEqual([]);
  },
  120_000,
);

// Kills: losing file content, the executable bit, link targets or directories on import.
test.each(formats)(
  "a %s bundle written by Git round-trips",
  async (format) => {
    const trip = trips.get(format);
    if (trip === undefined) throw new Error("missing round trip");
    const result = await importer().import(trip.head, trip.body);
    expect(result).toEqual({ ok: true, head: trip.head, entries: trip.expected });
  },
  30_000,
);

// Kills: removing a hardening flag, mounting a host path, or inheriting ambient Git configuration.
test("the container is networkless, read-only, hookless and config-isolated", () => {
  const argv = gitImportArgv({
    name: "cell-git-import-x",
    image,
    bundle: { format: "sha1", head: "a".repeat(40), pack: new Uint8Array(10) },
    resources: { memGiB: 1, cpuPct: 100, pids: 64 },
  });
  for (const flag of [
    "--network=none",
    "--read-only",
    "--cap-drop=ALL",
    "--security-opt=no-new-privileges",
    "--pull=never",
    "--userns=auto",
  ])
    expect(argv).toContain(flag);
  expect(argv.some((value) => value === "--volume" || value === "-v" || value === "--mount")).toBe(
    false,
  );
  expect(argv.slice(argv.indexOf("--") + 1, argv.indexOf("--") + 2)).toEqual([image]);
  for (const value of [
    "GIT_CONFIG_NOSYSTEM=1",
    "GIT_CONFIG_GLOBAL=/dev/null",
    "GIT_CONFIG_SYSTEM=/dev/null",
    "HOME=/nonexistent",
  ])
    expect(GIT_IMPORT_ENVIRONMENT).toContain(value);
  const config = new Map<string, string>();
  for (const value of GIT_IMPORT_ENVIRONMENT) {
    const match = /^GIT_CONFIG_(KEY|VALUE)_(\d+)=(.*)$/.exec(value);
    if (match !== null) config.set(`${match[1] ?? ""}${match[2] ?? ""}`, match[3] ?? "");
  }
  const pairs = new Map<string, string>();
  for (const [key, value] of config)
    if (key.startsWith("KEY")) pairs.set(value, config.get("VALUE" + key.slice(3)) ?? "");
  expect(pairs.get("core.hooksPath")).toBe("/dev/null");
  expect(pairs.get("protocol.allow")).toBe("never");
  expect(pairs.get("core.fsmonitor")).toBe("false");
  expect(GIT_IMPORT_ENVIRONMENT).toContain(`GIT_CONFIG_COUNT=${String(pairs.size)}`);
});

// Kills: a --tmpfs option Podman 4.9.3 refuses (nr_inodes= exits 125 before the container starts,
// so every import reports unavailable), or a scratch mount that loses its size cap or hardening.
test("the scratch tmpfs carries only options Podman 4.9.3 accepts for --tmpfs", () => {
  const argv = gitImportArgv({
    name: "cell-git-import-x",
    image,
    bundle: { format: "sha1", head: "a".repeat(40), pack: new Uint8Array(10) },
    resources: { memGiB: 1, cpuPct: 100, pids: 64 },
  });
  const specs = argv.filter((_, index) => argv[index - 1] === "--tmpfs");
  expect(specs).toHaveLength(1);
  const [destination, options] = (specs[0] ?? "").split(":");
  expect(destination).toBe("/import");
  const list = (options ?? "").split(",");
  const accepted = /^(?:rw|nosuid|nodev|noexec|mode=[0-7]{3,4}|size=\d+)$/;
  expect(list.filter((option) => !accepted.test(option))).toEqual([]);
  for (const option of ["rw", "nosuid", "nodev", "noexec", "mode=1777"])
    expect(list).toContain(option);
  expect(list.filter((option) => /^size=[1-9]\d*$/.test(option))).toHaveLength(1);
});

// Kills: running Podman for a bundle the host parser already refuses.
test("a header refusal never starts a container", async () => {
  const before = (await podman.calls()).length;
  const result = await importer().import(
    "a".repeat(40),
    new TextEncoder().encode("# v2 git bundle\n"),
  );
  expect(result).toEqual({ ok: false, reason: "bundle-header" });
  expect((await podman.calls()).length).toBe(before);
});

// Kills: leaving a timed-out container behind, or reporting a timeout as an import.
test("a timed-out import is refused and its container removed", async () => {
  const dir = await mkdtemp(join(root, "slow-"));
  const log = join(dir, "calls");
  const slow = join(dir, "podman");
  await writeFile(
    slow,
    `#!/bin/sh\necho "$1" >> '${log}'\n[ "$1" = rm ] && exit 0\n[ "$1" = container ] && exit 1\nexec sleep 30\n`,
  );
  await chmod(slow, 0o755);
  const trip = trips.get("sha1");
  if (trip === undefined) throw new Error("missing round trip");
  const result = await new GitBundleImporter({
    podman: [slow],
    podmanEnv: {},
    image,
    timeoutMs: 300,
  }).import(trip.head, trip.body);
  expect(result).toEqual({ ok: false, reason: "resource-limit" });
  expect(await Bun.file(log).text()).toBe("run\nrm\ncontainer\n");
}, 30_000);

// Kills: leaving a container behind after its output overran the bound, or importing the output.
test("an import whose output overruns the bound is refused and its container removed", async () => {
  const dir = await mkdtemp(join(root, "flood-"));
  const log = join(dir, "calls");
  const flood = join(dir, "podman");
  await writeFile(
    flood,
    `#!/bin/sh\necho "$1" >> '${log}'\n[ "$1" = rm ] && exit 0\n[ "$1" = container ] && exit 1\nexec head -c 40000000 /dev/zero\n`,
  );
  await chmod(flood, 0o755);
  const trip = trips.get("sha1");
  if (trip === undefined) throw new Error("missing round trip");
  const result = await new GitBundleImporter({
    podman: [flood],
    podmanEnv: {},
    image,
    limits: { maxExpandedBytes: 1024 },
  }).import(trip.head, trip.body);
  expect(result).toEqual({ ok: false, reason: "oversized" });
  expect(await Bun.file(log).text()).toBe("run\nrm\ncontainer\n");
}, 30_000);

// Kills: a Podman failure that is read as the bundle's refusal or as an import.
test("a Podman failure reports unavailable", async () => {
  const dir = await mkdtemp(join(root, "broken-"));
  const broken = join(dir, "podman");
  await writeFile(broken, "#!/bin/sh\nexit 125\n");
  await chmod(broken, 0o755);
  const trip = trips.get("sha1");
  if (trip === undefined) throw new Error("missing round trip");
  const result = await new GitBundleImporter({ podman: [broken], podmanEnv: {}, image }).import(
    trip.head,
    trip.body,
  );
  expect(result).toEqual({ ok: false, reason: "unavailable" });
});

// Kills: reading a container the kernel killed (the memory cgroup's OOM kill) as a bad bundle.
test("a killed import is refused as a resource limit", async () => {
  const dir = await mkdtemp(join(root, "killed-"));
  const killed = join(dir, "podman");
  await writeFile(
    killed,
    '#!/bin/sh\n[ "$1" = rm ] && exit 0\n[ "$1" = container ] && exit 1\nexit 137\n',
  );
  await chmod(killed, 0o755);
  const trip = trips.get("sha1");
  if (trip === undefined) throw new Error("missing round trip");
  const result = await new GitBundleImporter({ podman: [killed], podmanEnv: {}, image }).import(
    trip.head,
    trip.body,
  );
  expect(result).toEqual({ ok: false, reason: "resource-limit" });
});

// Kills: a pipeline whose status is only the last command's, so a failed rev-list is ignored.
test("the import script fails when rev-list fails", async () => {
  const dir = await mkdtemp(join(root, "revlist-"));
  const bin = join(dir, "bin");
  const work = join(dir, "work");
  await Bun.write(join(work, ".keep"), "");
  const git = join(bin, "git");
  await Bun.write(
    git,
    [
      "#!/bin/sh",
      '[ "$1" = init ] && exit 0',
      'case "$2" in',
      "  index-pack) cat >/dev/null ;;",
      '  cat-file) if [ "$3" = -t ]; then echo commit; else cat; fi ;;',
      "  rev-list) echo partial; exit 1 ;;",
      "esac",
      "",
    ].join("\n"),
  );
  await chmod(git, 0o755);
  const child = Bun.spawn(
    ["/bin/sh", "-c", GIT_IMPORT_SCRIPT, "cell-git-import", "a".repeat(40), "sha1", "1"],
    { cwd: work, env: { PATH: `${bin}:/usr/bin:/bin` }, stdin: "ignore", stdout: "pipe" },
  );
  const stdout = await new Response(child.stdout).text();
  expect(stdout).toBe("partial\n");
  expect(await child.exited).not.toBe(0);
});

// Kills: a default memory cap too small for the tmpfs a bundle at the size bound needs.
test("the memory cap must hold the scratch space of the largest bundle", () => {
  const resources = { memGiB: 1, cpuPct: 100, pids: 64 };
  expect(
    () => new GitBundleImporter({ podman: [podman.path], podmanEnv: {}, image }),
  ).not.toThrow();
  expect(
    () => new GitBundleImporter({ podman: [podman.path], podmanEnv: {}, image, resources }),
  ).toThrow();
  expect(
    () =>
      new GitBundleImporter({
        podman: [podman.path],
        podmanEnv: {},
        image,
        resources,
        limits: { maxBundleBytes: 128 * 1024 * 1024 },
      }),
  ).not.toThrow();
});

// Kills: accepting a relative Podman path, an unpinned image or a non-positive bound.
test("construction refuses unsafe options", () => {
  expect(() => new GitBundleImporter({ podman: ["podman"], podmanEnv: {}, image })).toThrow();
  expect(
    () => new GitBundleImporter({ podman: [podman.path], podmanEnv: {}, image: "alpine" }),
  ).toThrow();
  expect(
    () =>
      new GitBundleImporter({
        podman: [podman.path],
        podmanEnv: {},
        image,
        limits: { maxObjects: 0 },
      }),
  ).toThrow();
  expect(
    () => new GitBundleImporter({ podman: [podman.path], podmanEnv: {}, image, timeoutMs: -1 }),
  ).toThrow();
});
