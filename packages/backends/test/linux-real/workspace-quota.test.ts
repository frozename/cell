import type { SpawnInArgs } from "@cell/backends";
import type { Resources } from "@cell/contract";
import type { IsolationUnit } from "@cell/executor";

import { runStructuredExec, SyncQuota } from "@cell/executor";
import { afterAll, expect } from "bun:test";
import { execFile } from "node:child_process";
import { randomInt } from "node:crypto";
import { readFileSync, realpathSync } from "node:fs";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getgid, getuid } from "node:process";
import { promisify } from "node:util";

import { LinuxContainerBackend, readSlotProjectQuota } from "#linux-backend";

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

function makeBackend(
  workspaceSlots?: readonly { readonly name: string; readonly project: number }[],
): LinuxContainerBackend {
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
    ...(workspaceSlots === undefined ? {} : { workspaceSlots }),
  });
}

const execFileAsync = promisify(execFile);

// The slot's hard limits and the lease disk budget agree exactly, so the backend's budget match
// accepts the slot and the workload has one limit to breach.
const SLOT_QUOTA_BYTES = 4 * 1024 * 1024;
const SLOT_QUOTA_INODES = 4096;
const SLOT_QUOTA_DISK_GIB = SLOT_QUOTA_BYTES / 1024 ** 3;

function unescapeMountField(field: string): string {
  return field.replaceAll(/\\[0-7]{3}/g, (match) =>
    String.fromCharCode(Number.parseInt(match.slice(1), 8)),
  );
}

// The longest mount point covering `target`; the quota tools take a mount point, not a path.
function mountPointFor(target: string): string | undefined {
  try {
    const real = realpathSync(target);
    let best: string | undefined;
    for (const line of readFileSync("/proc/self/mountinfo", "utf8").split("\n")) {
      const mountPoint = unescapeMountField(line.split(" ")[4] ?? "");
      if (mountPoint === "") continue;
      const covers =
        real === mountPoint ||
        real.startsWith(mountPoint.endsWith("/") ? mountPoint : `${mountPoint}/`);
      if (covers && (best === undefined || mountPoint.length > best.length)) best = mountPoint;
    }
    return best;
  } catch {
    return undefined;
  }
}

/**
 * Assigns the project id, the inherit flag and the hard limits to `slotDir`, then verifies the
 * kernel reports exactly the limits asked for. The block unit differs between the quota tools
 * and is only readable once some limit exists, so both the block-unit and the byte-unit forms
 * are tried and only a verified form counts as provisioned.
 */
async function provisionProjectSlot(
  slotDir: string,
  projectId: number,
  bhardBytes: number,
  ihard: number,
): Promise<boolean> {
  const mount = mountPointFor(slotDir);
  if (mount === undefined) return false;
  try {
    await execFileAsync("chattr", ["+P", "-p", String(projectId), slotDir]);
  } catch {
    return false;
  }
  const blockBytes = (await readSlotProjectQuota(slotDir, projectId))?.blockBytes ?? 4096;
  const attempts: readonly (readonly [string, readonly string[]])[] = [
    [
      "setquota",
      [
        "-P",
        String(projectId),
        "0",
        String(Math.ceil(bhardBytes / blockBytes)),
        "0",
        String(ihard),
        mount,
      ],
    ],
    ["setquota", ["-P", String(projectId), "0", String(bhardBytes), "0", String(ihard), mount]],
    [
      "xfs_quota",
      [
        "-x",
        "-c",
        `limit -p bhard=${String(bhardBytes)} ihard=${String(ihard)} ${String(projectId)}`,
        mount,
      ],
    ],
  ];
  for (const [tool, args] of attempts) {
    try {
      await execFileAsync(tool, args);
    } catch {
      continue;
    }
    const quota = await readSlotProjectQuota(slotDir, projectId);
    if (quota?.hardBytes === bhardBytes && quota.hardInodes === ihard) return true;
  }
  return false;
}

// Best-effort cleanup: the temporary slot directory is removed either way, and a leftover limit
// on an unused project id would only waste quota-file space.
async function zeroProjectLimits(slotDir: string, projectId: number): Promise<void> {
  const mount = mountPointFor(slotDir);
  if (mount === undefined) return;
  try {
    await execFileAsync("setquota", ["-P", String(projectId), "0", "0", "0", "0", mount]);
  } catch {
    // The host may provision only through the other tool.
  }
  try {
    await execFileAsync("xfs_quota", [
      "-x",
      "-c",
      `limit -p bzero=0 izero=0 ${String(projectId)}`,
      mount,
    ]);
  } catch {
    // Best-effort cleanup only.
  }
}

// Provisions a throwaway slot to learn whether this host can enforce project quota at all: the
// kernel only accepts a project id or an inherit flag from the init user namespace, so a
// rootless host or a filesystem without quota support reports false and the slot test skips
// instead of passing without an enforced limit.
async function canProvisionProjectQuota(): Promise<boolean> {
  const dir = await mkdtemp(join(tmpdir(), "cell-projprobe-"));
  const projectId = 60_000 + randomInt(0, 5_000);
  try {
    return await provisionProjectSlot(dir, projectId, SLOT_QUOTA_BYTES, SLOT_QUOTA_INODES);
  } finally {
    await zeroProjectLimits(dir, projectId);
    await rm(dir, { recursive: true, force: true });
  }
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

// The slot quota test needs the same enforced project quota as the workload test plus a host
// that can provision a slot on it; the probe runs only when the quota precondition already
// holds, and hosts that cannot provision skip instead of passing without an enforced limit.
const slotQuotaReady = quotaReady && (await canProvisionProjectQuota());
const slotQuotaTest = realPodmanTest(slotQuotaReady);

// Kills: a configured slot pool whose project limit the kernel does not enforce, and a workload
// stopped by that limit reported under any code other than quota.
slotQuotaTest(
  "real Podman stops a workload at the slot's project quota and reports quota",
  async () => {
    const projectId = 60_000 + randomInt(0, 5_000);
    const slotName = `slot-${String(projectId)}`;
    const slotDir = join(workspaceRoot, slotName);
    const leaseId = "quota-slot-workload";
    const quotaLimits = { ...limits, diskGiB: SLOT_QUOTA_DISK_GIB, inodes: SLOT_QUOTA_INODES };
    await mkdir(workspaceRoot, { recursive: true });
    await mkdir(dependencyRoot, { recursive: true });
    await mkdir(slotDir, { recursive: true });
    leases.add(leaseId);
    const provisioned = await provisionProjectSlot(
      slotDir,
      projectId,
      SLOT_QUOTA_BYTES,
      SLOT_QUOTA_INODES,
    );
    // The gate probe provisioned a throwaway slot moments ago; a failure here means the host
    // stopped being able to provision, which is a regression worth failing on, not skipping.
    if (!provisioned)
      throw new Error("project slot provisioning failed on a provision-capable host");
    const backend = makeBackend([{ name: slotName, project: projectId }]);
    try {
      const workspace = await backend.createWorkspace(leaseId, slotName);
      const unit = await backend.createLease({
        leaseId,
        kind: "terminal",
        workspaceRoot: workspace,
        limits: quotaLimits,
        image,
      });
      try {
        const result = await runStructuredExec({
          unit,
          kind: "terminal",
          limits: quotaLimits,
          args: {
            execId: "inv-slot-fill",
            argv: ["/bin/sh", "-c", "dd if=/dev/zero of=/workspace/fill bs=64k count=128"],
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
    } finally {
      await zeroProjectLimits(slotDir, projectId);
      await rm(slotDir, { recursive: true, force: true });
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
