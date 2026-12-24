import type { NodeService } from "@cell/node";

import { backendsForPlatform } from "@cell/backends";
import { createNodeService } from "@cell/node";
import { join } from "node:path";

import { clientId, podmanSpawnLog, type SpawnSource } from "./harness.js";
import { createIssuer, nodeDependencies, type podman } from "./node.js";

type PodmanPaths = Parameters<typeof podman>[0];
type AdoptEvent = { readonly outcome: string; readonly verdict?: string };

/**
 * A real Linux node with workspace reuse on. The Podman store and its configuration are the
 * shared ones under `paths.root`, which hold the CI image; workspaces, dependency views, the
 * dependency cache and the spawn log all live under `own`, a root only this caller uses.
 */
export async function startReuseNode(
  paths: PodmanPaths,
  own: string,
  options: { image: string; stateDir: string; registryHome: string; events: AdoptEvent[] },
): Promise<{ service: NodeService; bearer: string; spawns: SpawnSource }> {
  const spawnLog = await podmanSpawnLog(join(own, "podman-log"), "/usr/bin/podman");
  const [backend] = backendsForPlatform("linux", {
    root: paths.root,
    workspaceRoot: join(own, "workspaces"),
    dependencyRoot: join(own, "dependencies"),
    dependencyCacheRoot: join(own, "dependency-cache"),
    home: paths.home,
    configHome: paths.configHome,
    containersConfig: paths.containersConfig,
    imageAllowlist: [options.image],
    envAllowlist: [],
    lazyLeaseContainer: true,
    podmanPath: spawnLog.path,
    registry: { default: options.registryHome + "/", scopes: {}, auth: {} },
  });
  if (backend === undefined) throw new Error("Missing Linux backend");
  const issuer = createIssuer();
  const service = await createNodeService(
    nodeDependencies(
      {
        backend,
        databasePath: join(options.stateDir, "node.db"),
        prepare: "registry",
        execTimings: "trailer",
        workspaceReuse: "on",
        retainS: 600,
        onWorkspaceAdopt: (event) => {
          options.events.push(event);
        },
      },
      issuer,
    ),
  );
  return { service, bearer: issuer.issue(clientId), spawns: spawnLog.source };
}

/** Runs the cleanups last-registered first, each one even when a later-registered one threw. */
export async function runCleanups(cleanups: (() => Promise<unknown>)[]): Promise<void> {
  const cleanup = cleanups.pop();
  if (cleanup === undefined) return;
  try {
    await cleanup();
  } finally {
    await runCleanups(cleanups);
  }
}
