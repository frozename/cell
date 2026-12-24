import type { NodeService } from "@cell/node";

import { createNodeService } from "@cell/node";
import { expect, test } from "bun:test";
import { mkdir, rm } from "node:fs/promises";
import { join } from "node:path";

import { fakeBackend } from "./e2e/fake-backend.js";
import {
  tempDirectory,
  writeClientState,
  writeFixtureRepo,
  writeManyFiles,
} from "./e2e/fixture.js";
import { cli, type ClientConfig, clientId, recordRun, type RunSample } from "./e2e/harness.js";
import { createIssuer, nodeDependencies } from "./e2e/node.js";
import { changeBulkFile, oneFileArchiveBytes, reuseSeries } from "./e2e/reuse.js";

const files = 2000;
const otherClient = "e2e-other-client";

type AdoptEvent = { readonly leaseId: string; readonly outcome: string; readonly verdict?: string };

type ReuseNode = {
  worktree: string;
  service: NodeService;
  events: AdoptEvent[];
  granted: Set<string>;
  /** Client state for `client` with `repoKey`, written in its own state directory. */
  config(client?: string, repoKey?: string): Promise<ClientConfig>;
};

async function withReuseNode(
  reuse: "on" | undefined,
  run: (node: ReuseNode) => Promise<void>,
): Promise<void> {
  const worktree = await tempDirectory("reuse-worktree");
  const stateRoot = await tempDirectory("reuse-state");
  const workspaceRoot = await tempDirectory("reuse-workspaces");
  try {
    await writeFixtureRepo(worktree, undefined, { lockfile: false });
    await writeManyFiles(worktree, files);
    const { backend } = fakeBackend({ workspaceRoot, disk: true });
    const issuer = createIssuer();
    const events: AdoptEvent[] = [];
    const service = await createNodeService(
      nodeDependencies(
        {
          backend,
          databasePath: join(stateRoot, "node.db"),
          prepare: "none",
          ...(reuse === undefined ? {} : { workspaceReuse: reuse }),
          retainS: 600,
          clients: [otherClient],
          onWorkspaceAdopt: (event) => {
            events.push(event);
          },
        },
        issuer,
      ),
    );
    let states = 0;
    try {
      await run({
        worktree,
        service,
        events,
        granted: new Set<string>(),
        async config(client = clientId, repoKey?: string): Promise<ClientConfig> {
          const stateDir = join(stateRoot, "client-" + String(states++));
          await mkdir(stateDir);
          await writeClientState(stateDir, worktree, client, repoKey);
          return { service, stateDir, bearer: issuer.issue(client), client };
        },
      });
    } finally {
      await service.close();
    }
  } finally {
    await Promise.all(
      [worktree, stateRoot, workspaceRoot].map((path) =>
        rm(path, { recursive: true, force: true }),
      ),
    );
  }
}

function bulkNeed(sample: RunSample): number {
  return (sample.syncNeed ?? []).filter((path) => path.startsWith("bulk/")).length;
}

// Kills: a reused workspace that transfers more than the changed file, a sync plan computed
// against an empty tree instead of the adopted one, or an adoption that drifts the tree so a
// later lease resends a directory.
test("C32: each lease after a one-file change transfers only that file", async () => {
  await withReuseNode("on", async (node) => {
    const series = await reuseSeries(node.worktree, await node.config(), node.granted, {
      warm: 3,
    });
    expect(series.cold.rc).toBe(0);
    expect(bulkNeed(series.cold)).toBe(files);
    expect(series.warm.map(({ changed, sample }) => [sample.rc, sample.syncNeed, changed])).toEqual(
      series.warm.map(({ changed }) => [0, [changed], changed]),
    );
    for (const { sample } of series.warm) expect(sample.syncApplyBytes).toBe(oneFileArchiveBytes);
    const outcomes = node.events.map(({ outcome, verdict }) => [outcome, verdict]);
    expect(outcomes).toEqual([
      ["skipped:no-donor", undefined],
      ...series.warm.map(() => ["adopted", "clean"]),
    ]);
  });
}, 120_000);

// Kills: reuse turning on without the node opting in.
test("reuse is off by default and every lease transfers the whole tree", async () => {
  await withReuseNode(undefined, async (node) => {
    const series = await reuseSeries(node.worktree, await node.config(), node.granted, {
      warm: 1,
    });
    const [warm] = series.warm;
    expect(bulkNeed(series.cold)).toBe(files);
    expect(warm === undefined ? 0 : bulkNeed(warm.sample)).toBe(files);
    expect(node.events.some(({ outcome }) => outcome === "adopted")).toBe(false);
  });
}, 120_000);

// Kills: binding a retained workspace across clients, kinds or workspace keys, which would
// hand one tenant's tree to another or skip the full transfer a new key needs.
test.each<[string, "same" | "client" | "repo", "test" | "build"]>([
  ["a different client", "client", "test"],
  ["a different kind", "same", "build"],
  ["a different workspace key", "repo", "test"],
])(
  "a retained workspace is never reused for %s",
  async (_name, who, checkClass) => {
    await withReuseNode("on", async (node) => {
      const first = await recordRun(
        cli(node.worktree, "test", ["/bin/true"]),
        await node.config(),
        node.granted,
      );
      expect(first.rc).toBe(0);
      await changeBulkFile(node.worktree, 0);
      const config =
        who === "client"
          ? await node.config(otherClient)
          : who === "repo"
            ? await node.config(clientId, "e2e-other-repo")
            : await node.config();
      const second = await recordRun(
        cli(node.worktree, checkClass, ["/bin/true"]),
        config,
        node.granted,
      );
      expect(second.rc).toBe(0);
      expect(bulkNeed(second)).toBe(files);
      expect(node.events.map(({ outcome }) => outcome)).toEqual([
        "skipped:no-donor",
        "skipped:no-donor",
      ]);
    });
  },
  120_000,
);
