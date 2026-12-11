import type { DataPlaneVerb } from "@cell/contract";
import type { NodeService, NodeServiceDependencies } from "@cell/node";

import { backendsForPlatform, type LinuxBackendConfiguration } from "@cell/backends";
import { createNodeService } from "@cell/node";
import { randomBytes } from "node:crypto";
import { join } from "node:path";

import { type Config, SetupError } from "./config.js";
import { nodeId } from "./credentials.js";

const verbs: readonly DataPlaneVerb[] = [
  "hello",
  "version",
  "probe",
  "sync-plan",
  "sync-apply",
  "exec",
  "run",
  "signal",
];
const bun = "1.4.3";
const classId = "check-m";
const flavour = "linux-container";
const sshPlaceholder = {
  host: "node.example.com",
  port: 22,
  user: "sandbox",
  hostKeyFingerprint: "SHA256:" + "A".repeat(43),
};

function admission(): NodeServiceDependencies["admission"] {
  return {
    catalogue: () => ({
      enabled: true,
      draining: false,
      classes: [
        {
          id: classId,
          kind: "check",
          flavours: [flavour],
          limits: { memGiB: 2, cpuPct: 200, pids: 256, timeoutS: 120, outputMaxBytes: 1_048_576 },
          maxTtlS: 900,
          network: { runtime: "none", prepare: "none" },
        },
      ],
      flavours: [{ flavour, bun: [bun] }],
    }),
    // Static inputs for one local demo. Production must account for host pressure and commitments.
    gateInputs: () => ({ load1: 0, hostMemoryAvailableGiB: 8, swapPct: 0, guardBand: "open" }),
    thresholds: { hostMemoryReserveGiB: 1, maxLoad1: 8, maxSwapPct: 50 },
    priorityCap: () => 3,
    activeLeaseLimit: 1,
    pool: "demo",
    poolTotals: { memGiB: 2, cpuQuotaPct: 200, slots: 1 },
    selectSlot: () => "slot-0",
  };
}

export async function openNode(
  config: Config,
  credentials: Pick<NodeServiceDependencies, "controlKeys" | "decodeCredential" | "verifier">,
): Promise<NodeService> {
  const options: LinuxBackendConfiguration = {
    root: config.nodeRoot,
    imageAllowlist: [config.image],
    envAllowlist: [],
  };
  const backend = backendsForPlatform(process.platform, options).find(
    (candidate) => candidate.flavour === flavour,
  );
  if (backend === undefined)
    throw new SetupError("This example requires the Linux container backend");
  if (!(await backend.probe()).available) {
    throw new SetupError(
      "Linux backend probe failed. Check the Podman setup in the example README",
    );
  }

  return await createNodeService({
    ...credentials,
    node: nodeId,
    databasePath: join(config.nodeRoot, "demo.sqlite"),
    admission: admission(),
    isOperator: () => false,
    execTokenKey: randomBytes(32),
    execVerbs: () => verbs,
    sshEndpoint: () => sshPlaceholder,
    hostReport: () => ({
      os: "linux",
      arch: process.arch,
      cpuCount: 2,
      host: { load1: 0, swapPct: 0, swapTrend: "steady", freeDiskGiB: 10, freeInodesPct: 100 },
      guard: { state: "open", probes: [] },
    }),
    resolveBackend: (requestedFlavour, requestedClass) =>
      requestedFlavour === flavour && requestedClass === classId ? backend : undefined,
    describeDataPlane: () => ({
      root: "/workspace",
      toolchains: { bun: [bun] },
      implementedVerbs: verbs,
      prepareNetwork: "none",
    }),
    hasMaintenanceGrant: () => false,
    allowedEnv: new Set(),
    workspaceRetention: { retainS: 0, minRetainS: 0 },
  });
}
