import type { SpawnInArgs } from "@cell/backends";
import type { Resources } from "@cell/contract";
import type { IsolationUnit } from "@cell/executor";

import { runStructuredExec, SyncQuota } from "@cell/executor";
import { afterAll, expect } from "bun:test";
import { mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getgid, getuid } from "node:process";

import { LinuxContainerBackend } from "#linux-backend";

import { enforcedProjectQuota, realPodmanGate, realPodmanTest } from "./preflight.js";

const ready = await realPodmanGate();
const test = realPodmanTest(ready);
// The workload quota test needs enforced project quota on the filesystem backing the temporary
// directory: without a project limit on the workspace the workload write succeeds, and there is
// no breach to report. Hosts without that quota skip just this test.
const quotaReady = ready && enforcedProjectQuota(tmpdir());
const quotaTest = realPodmanTest(quotaReady);

const image =
  "docker.io/library/redis@sha256:6b645a37f49b0546582468706b32e71a8b7fbb5ba4583d0f9e27a8004716b738";
const root = join(tmpdir(), "cell-podman-integration");
const workspaceRoot = join(root, "workspaces");
const dependencyRoot = join(root, "dependencies");
const limits = { memGiB: 1, cpuPct: 100, pids: 64, timeoutS: 30, outputMaxBytes: 4096 };
const leases = new Set<string>();

function makeBackend(): LinuxContainerBackend {
  const uid = getuid?.();
  const gid = getgid?.();
  if (uid === undefined || gid === undefined) throw new Error("Linux identity unavailable");
  return new LinuxContainerBackend({
    root,
    workspaceRoot,
    dependencyRoot,
    podmanPath: "/usr/bin/podman",
    imageAllowlist: [image],
    envAllowlist: [],
    home: join(root, "podman", "home"),
    configHome: join(root, "podman", "config"),
    containersConfig: join(root, "podman", "containers.conf"),
    serviceUid: uid,
    serviceGid: gid,
    identityProvider: () => ({ uid, gid }),
  });
}

async function withQuotaLease(
  leaseId: string,
  leaseLimits: Resources,
  run: (
    unit: IsolationUnit,
    applier: NonNullable<IsolationUnit["workspaceApplier"]>,
  ) => Promise<void>,
): Promise<void> {
  const backend = makeBackend();
  await mkdir(workspaceRoot, { recursive: true });
  await mkdir(dependencyRoot, { recursive: true });
  const workspace = join(workspaceRoot, leaseId);
  await mkdir(join(workspace, "node_modules"), { recursive: true });
  leases.add(leaseId);
  try {
    const unit = await backend.createLease({
      leaseId,
      kind: "terminal",
      workspaceRoot: workspace,
      limits: leaseLimits,
    });
    try {
      if (unit.workspaceApplier === undefined)
        throw new Error("Linux workspace applier unavailable");
      await run(unit, unit.workspaceApplier);
    } finally {
      await unit.cleanup();
    }
  } finally {
    await backend.removeWorkspaceTree(leaseId);
  }
}

// Kills: admitting a batch beyond the lease disk budget or reporting the breach under another code.
test("real Podman reports a workspace breach beyond the lease disk budget as quota", async () => {
  await withQuotaLease(
    "quota-disk",
    { ...limits, diskGiB: 0.000001 },
    async (_unit, applier): Promise<void> => {
      const data = new Uint8Array(2000);
      const refused = await applier
        .installEntries([
          {
            path: "big",
            data,
            size: data.length,
            mode: 0o640,
            sparse: false,
            type: "file",
            mtime: "10.123",
          },
        ])
        .catch((error: unknown) => error);
      expect(refused).toBeInstanceOf(SyncQuota);
      expect((refused as SyncQuota).code).toBe("quota");
    },
  );
}, 60_000);

// Requires enforced project quota on the filesystem backing the temporary directory, the same
// precondition the per-slot layout exists for; hosts without it skip this test. Kills: reporting
// a workload stopped by that quota as an ordinary exit, as unavailable, or with the workload's
// own text.
quotaTest(
  "real Podman reports a workload write past the workspace quota as quota",
  async () => {
    const backend = makeBackend();
    const leaseId = "quota-workload";
    await mkdir(workspaceRoot, { recursive: true });
    await mkdir(dependencyRoot, { recursive: true });
    await mkdir(join(workspaceRoot, leaseId), { recursive: true });
    leases.add(leaseId);
    const quotaLimits = { ...limits, diskGiB: 0.001 };
    const unit = await backend.createLease({
      leaseId,
      kind: "terminal",
      workspaceRoot: join(workspaceRoot, leaseId),
      limits: quotaLimits,
      image,
    });
    try {
      const result = await runStructuredExec({
        unit,
        kind: "terminal",
        limits: quotaLimits,
        args: {
          execId: "inv-workload",
          argv: ["/bin/sh", "-c", "dd if=/dev/zero of=/workspace/fill bs=64k count=64"],
          cwd: ".",
          env: {},
          stdin: null,
          timeoutS: 30,
          outputMaxBytes: 4096,
        },
        allowedEnv: new Set(),
        isCredentialValue: () => false,
        signal: new AbortController().signal,
        stdout: (): void => undefined,
        stderr: (): void => undefined,
      });
      expect(result.ok).toBe(false);
      expect(result.ok ? undefined : result.error.code).toBe("quota");
    } finally {
      await unit.cleanup();
      await backend.removeWorkspaceTree(leaseId);
    }
  },
  60_000,
);

// Kills: leaving the tmpfs mounts unbounded so a disk-fill workload exhausts the host filesystem.
test("real Podman stops a disk-fill workload at the tmpfs size limit", async () => {
  const backend = makeBackend();
  const leaseId = "quota-tmpfs";
  await mkdir(workspaceRoot, { recursive: true });
  await mkdir(dependencyRoot, { recursive: true });
  leases.add(leaseId);
  const quotaLimits = { ...limits, diskGiB: 0.001 };
  try {
    await backend.createUnit({ leaseId, kind: "check", limits: quotaLimits, image });
    await backend.startUnit(leaseId);
    const request: SpawnInArgs = {
      leaseId,
      execId: "inv-fill",
      argv: ["/bin/sh", "-c", "dd if=/dev/zero of=/tmp/fill bs=64k count=64"],
      cwd: ".",
      env: {},
      stdin: null,
      limits: quotaLimits,
      signal: new AbortController().signal,
    };
    const result = await backend.execUnit(request);
    expect(result.code).not.toBe(0);
    expect(new TextDecoder().decode(result.stderr)).toMatch(/no space left/i);
  } finally {
    await backend.releaseUnit(leaseId);
    await backend.removeWorkspaceTree(leaseId);
  }
}, 60_000);

// Kills: the probe accepting a unit whose tmpfs mounts ignore the lease disk limit.
test("real Podman probe verifies the tmpfs size limit inside the unit", async () => {
  const probe = await makeBackend().probe();
  expect(probe.available, probe.detail).toBe(true);
}, 60_000);

afterAll(async () => {
  if (!ready) return;
  for (const leaseId of leases) {
    const backend = makeBackend();
    try {
      await backend.releaseUnit(leaseId);
    } catch (error: unknown) {
      console.error(`quota cleanup release ${leaseId} failed:`, error);
    }
    try {
      await backend.removeWorkspaceTree(leaseId);
    } catch (error: unknown) {
      console.error(`quota cleanup workspace ${leaseId} failed:`, error);
    }
  }
}, 120_000);
