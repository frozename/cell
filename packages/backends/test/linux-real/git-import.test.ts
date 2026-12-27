import { expect } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { GitBundleImporter } from "#linux-git-import";

import { buildCorpus, buildRoundTrip, type CorpusCase } from "../linux/git-corpus.js";
import { FixtureRepo, type Format } from "../linux/git-fixture.js";
import { realPodmanGate, realPodmanTest } from "./preflight.js";
import { leftovers, preparePodman, type RealPodman, sandboxImage } from "./real-importer.js";

const ready = await realPodmanGate();
const test = realPodmanTest(ready);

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
    const real = await preparePodman(root);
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
