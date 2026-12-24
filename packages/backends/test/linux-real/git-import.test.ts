import { expect } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getuid } from "node:process";

import { GitBundleImporter } from "#linux-git-import";

import { buildCorpus, buildRoundTrip, type CorpusCase } from "../linux/git-corpus.js";
import { FixtureRepo, type Format } from "../linux/git-fixture.js";
import { realPodmanGate, realPodmanTest } from "./preflight.js";

const ready = await realPodmanGate();
const test = realPodmanTest(ready);

// The CI job builds the pinned sandbox image into this shared store; each test keeps its own
// Podman home, configuration and fixture repositories under a root it removes afterwards.
const store = join(tmpdir(), "cell-podman-integration", "podman", "root");
const imageName = "localhost/cell-linux-sandbox";

interface RealPodman {
  readonly argv: readonly string[];
  readonly env: Readonly<Record<string, string>>;
}

function realPodman(root: string): RealPodman {
  const uid = getuid?.();
  if (uid === undefined) throw new Error("Linux identity unavailable");
  const runtime = "/run/user/" + String(uid);
  return {
    argv: ["/usr/bin/podman", "--root", store, "--runroot", join(runtime, "cell-podman")],
    env: {
      HOME: join(root, "home"),
      XDG_CONFIG_HOME: join(root, "config"),
      CONTAINERS_CONF: join(root, "containers.conf"),
      PATH: "/usr/bin:/bin",
      XDG_RUNTIME_DIR: runtime,
      DBUS_SESSION_BUS_ADDRESS: "unix:path=" + runtime + "/bus",
    },
  };
}

async function podman(real: RealPodman, args: readonly string[]): Promise<string> {
  const child = Bun.spawn({
    cmd: [...real.argv, ...args],
    env: real.env,
    stdout: "pipe",
    stderr: "pipe",
  });
  const [out, err, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  if (code !== 0) throw new Error("Unexpected Podman exit " + String(code) + ": " + err);
  return out;
}

async function sandboxImage(real: RealPodman): Promise<string> {
  const refs: unknown = JSON.parse(
    await podman(real, [
      "image",
      "inspect",
      "--format",
      "{{json .RepoDigests}}",
      imageName + ":ci",
    ]),
  );
  const list: readonly unknown[] = Array.isArray(refs) ? refs : [];
  const ref = list.find(
    (value: unknown) => typeof value === "string" && value.startsWith(imageName + "@sha256:"),
  );
  if (typeof ref !== "string") throw new Error("Missing local sandbox image digest");
  return ref;
}

async function withImporter(
  prefix: string,
  run: (
    importer: (limits?: CorpusCase["limits"]) => GitBundleImporter,
    repo: (format: Format) => Promise<FixtureRepo>,
    real: RealPodman,
  ) => Promise<void>,
): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), prefix));
  try {
    await mkdir(join(root, "home"), { recursive: true });
    await mkdir(join(root, "config"), { recursive: true });
    await mkdir(join(root, "repos"), { recursive: true });
    await writeFile(join(root, "containers.conf"), '[engine]\ncgroup_manager = "systemd"\n');
    const real = realPodman(root);
    const image = await sandboxImage(real);
    await run(
      (limits) => new GitBundleImporter({ podman: real.argv, podmanEnv: real.env, image, limits }),
      (format) => FixtureRepo.create(join(root, "repos"), format),
      real,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

async function leftovers(real: RealPodman): Promise<string> {
  return (
    await podman(real, [
      "ps",
      "--all",
      "--filter",
      "name=^cell-git-import-",
      "--format",
      "{{.Names}}",
    ])
  ).trim();
}

// Kills: an importer that loses content, modes or links under the real image's Git, or leaves
// its container behind.
test("real Podman imports Git-written sha1 and sha256 bundles exactly", async () => {
  await withImporter("cell-git-import-trip-", async (importer, repo, real) => {
    for (const format of ["sha1", "sha256"] as const) {
      const trip = await buildRoundTrip(await repo(format));
      expect(await importer().import(trip.head, trip.body)).toEqual({
        ok: true,
        head: trip.head,
        entries: trip.expected,
      });
    }
    expect(await leftovers(real)).toBe("");
  });
}, 180_000);

// Kills: any refusal layer that the real image's Git or the container boundary bypasses, and a
// real Podman run that fails before the script (reported unavailable) or refuses for another reason.
test("real Podman refuses the whole malicious-bundle corpus", async () => {
  await withImporter("cell-git-import-corpus-", async (importer, repo, real) => {
    const corpus = await buildCorpus(await repo("sha1"));
    const outcomes = [];
    for (const item of corpus) {
      const result = await importer(item.limits).import(item.head, item.body);
      outcomes.push({ item, reason: result.ok ? "accepted" : result.reason });
    }
    expect(corpus.length).toBeGreaterThanOrEqual(70);
    expect(
      outcomes
        .filter(
          ({ item, reason }) =>
            reason === "accepted" || reason === "unavailable" || (item.reason ?? reason) !== reason,
        )
        .map(({ item, reason }) => `${item.name}: ${reason}`),
    ).toEqual([]);
    expect(await leftovers(real)).toBe("");
  });
}, 600_000);
