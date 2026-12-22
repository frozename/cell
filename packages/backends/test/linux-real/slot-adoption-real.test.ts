import { readEnv, WorkspaceAdoptionPreChange } from "@cell/executor";
import { afterAll, expect } from "bun:test";
import { mkdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getgid, getuid } from "node:process";

import { LinuxContainerBackend, readSlotProjectAttrs, readSlotProjectQuota } from "#linux-backend";

import { realPodmanGate, realPodmanTest } from "./preflight.js";

// Provisioning project slots needs root — `chattr +P` and the quota tools refuse outside the
// init user namespace — so these tests never provision anything themselves. The operator
// provisions the slots once, per the storage docs recipe, and hands them over through the
// environment; without the handover the tests skip, so the default test path never carries a
// root-only helper.
const ready = await realPodmanGate();

const image =
  "docker.io/library/redis@sha256:6b645a37f49b0546582468706b32e71a8b7fbb5ba4583d0f9e27a8004716b738";
const root = join(tmpdir(), "cell-podman-integration");
const dependencyRoot = join(root, "dependencies");
const limits = { memGiB: 1, cpuPct: 100, pids: 64, timeoutS: 30, outputMaxBytes: 4096 };
const leases = new Set<string>();

const SLOT_NAME = "slot-0";
const SECOND_SLOT_NAME = "slot-b";
const provisionedWorkspaces = readEnv("CELL_REAL_QUOTA_WORKSPACES") ?? "";
const provisionedProject = Number.parseInt(readEnv("CELL_REAL_QUOTA_SLOT_PROJECT") ?? "", 10);
const slotHandoverReady =
  provisionedWorkspaces !== "" &&
  Number.isSafeInteger(provisionedProject) &&
  provisionedProject > 0;
const slotAdoptionTest = realPodmanTest(ready && slotHandoverReady);

// The cross-slot test needs a second, distinct project on the same handover root: the two
// slots' differing project IDs are the whole point, because the kernel's refusal to move a
// tree between them is the premise in-place adoption exists for.
const secondProject = Number.parseInt(readEnv("CELL_REAL_QUOTA_SLOT_B_PROJECT") ?? "", 10);
const pairHandoverReady =
  slotHandoverReady && Number.isSafeInteger(secondProject) && secondProject > 0;
const pairAdoptionTest = realPodmanTest(ready && pairHandoverReady);
if (ready && slotHandoverReady && !pairHandoverReady) {
  console.error(
    `real cross-slot adoption test: skipped — set CELL_REAL_QUOTA_SLOT_B_PROJECT to a second, ` +
      `distinct project id and provision <root>/${SECOND_SLOT_NAME} for it alongside the slot ` +
      "handed over through CELL_REAL_QUOTA_WORKSPACES, per the storage docs recipe.",
  );
}

function makeBackend(
  workspaceSlots: readonly { readonly name: string; readonly project: number }[],
): LinuxContainerBackend {
  const uid = getuid?.();
  const gid = getgid?.();
  if (uid === undefined || gid === undefined) throw new Error("Linux identity unavailable");
  return new LinuxContainerBackend({
    root,
    workspaceRoot: provisionedWorkspaces,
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
    workspaceSlots,
  });
}

/** The bindings record the backend writes under the workspace root; absence means an empty pool state. */
async function readBindings(workspaces: string): Promise<Record<string, string>> {
  let contents: string;
  try {
    contents = await readFile(join(workspaces, ".cell-slots", "bindings.json"), "utf8");
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return {};
    throw error;
  }
  const record: unknown = JSON.parse(contents);
  expect(typeof record === "object" && record !== null && "bindings" in record).toBe(true);
  return (record as { bindings: Record<string, string> }).bindings;
}

/** The quarantine holds of the bindings record: the slots a quarantined tree still charges. */
async function readHolds(workspaces: string): Promise<Record<string, string>> {
  let contents: string;
  try {
    contents = await readFile(join(workspaces, ".cell-slots", "bindings.json"), "utf8");
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return {};
    throw error;
  }
  const record: unknown = JSON.parse(contents);
  expect(typeof record === "object" && record !== null && "bindings" in record).toBe(true);
  return (record as { holds?: Record<string, string> }).holds ?? {};
}

/**
 * The slot directory's project attributes, or a failure: on a ready handover host an
 * unreadable attribute is an opted-in failure, never a skip.
 */
async function requireSlotProjectAttrs(directory: string, project: number): Promise<void> {
  const attrs = await readSlotProjectAttrs(directory);
  if (attrs === undefined)
    throw new Error(
      `slot ${directory} does not report project attributes for project ${String(project)}`,
    );
  expect(attrs.projectId).toBe(project);
  expect(attrs.projectInherit).toBe(true);
}

// Kills: an adoption that renames the tree across the project boundary — which the kernel
// refuses — or that transfers the binding without checking the slot's enforced quota against
// the adopter's budget first.
slotAdoptionTest(
  "real in-place adoption hands the slot binding over without crossing the project",
  async () => {
    const workspaces = provisionedWorkspaces;
    const project = provisionedProject;
    const slotDir = join(workspaces, SLOT_NAME);
    // The operator handed the slot over: a slot that no longer reports enforced limits is an
    // opted-in failure, not a skip.
    const quota = await readSlotProjectQuota(slotDir, project);
    if (quota?.hardBytes === undefined || quota.hardInodes === undefined)
      throw new Error(
        `slot ${slotDir} does not report enforced project quota for project ${String(project)}`,
      );
    const backend = makeBackend([{ name: SLOT_NAME, project }]);
    await mkdir(dependencyRoot, { recursive: true });
    const donor = "slot-adopt-donor";
    const taker = "slot-adopt-taker";
    leases.add(donor);
    leases.add(taker);
    const workspace = await backend.createWorkspace(donor, SLOT_NAME);
    await writeFile(join(workspace, "keep"), "kept");
    // The lease disk budget matches the slot's limits exactly, so the backend's budget match
    // accepts the adopter while a doubled byte budget must still refuse.
    const matching = { ...limits, diskGiB: quota.hardBytes / 1024 ** 3, inodes: quota.hardInodes };
    try {
      // A budget that does not match the slot's enforced quota refuses before any change: the
      // bindings record still names the donor, and the tree never moved or was touched.
      const mismatched = { ...matching, diskGiB: matching.diskGiB * 2 };
      const refused = await backend
        .adoptWorkspaceTree(donor, taker, SLOT_NAME, mismatched)
        .catch((error: unknown) => error);
      expect(refused).toBeInstanceOf(WorkspaceAdoptionPreChange);
      expect(await readBindings(workspaces)).toEqual({ [donor]: SLOT_NAME });
      expect(await readFile(join(workspace, "keep"), "utf8")).toBe("kept");
      // The matching budget transfers the binding in place: no rename ran, the tree stayed
      // under the donor's project, and the adopter now owns the slot.
      expect(await backend.adoptWorkspaceTree(donor, taker, SLOT_NAME, matching)).toBe(workspace);
      expect(await readFile(join(workspace, "keep"), "utf8")).toBe("kept");
      expect(await readBindings(workspaces)).toEqual({ [taker]: SLOT_NAME });
      // The slot directory still carries its project and inherit flag: the tree the kernel
      // charges to the project never left it.
      await requireSlotProjectAttrs(slotDir, project);
    } finally {
      // The transfer left the donor unbound: its removal finds no tree and touches nothing,
      // while the adopter's removal takes the tree and the inherited binding away.
      await backend.removeWorkspaceTree(taker);
      await backend.removeWorkspaceTree(donor);
      leases.delete(taker);
      leases.delete(donor);
    }
  },
  60_000,
);

// Kills: a design that renames a tree between two slots instead of transferring the binding,
// on the very filesystem the slot layout exists for. Both slots carry distinct project IDs
// with the inherit flag, and the kernel refuses the move with EXDEV: in-place adoption is the
// only safe adoption under a slot pool, which is why this test pins the refusal itself.
pairAdoptionTest(
  "real kernel refuses a cross-project workspace rename with EXDEV",
  async () => {
    const workspaces = provisionedWorkspaces;
    const project = provisionedProject;
    const backend = makeBackend([
      { name: SLOT_NAME, project },
      { name: SECOND_SLOT_NAME, project: secondProject },
    ]);
    await mkdir(dependencyRoot, { recursive: true });
    const donor = "slot-exdev-donor";
    leases.add(donor);
    const workspace = await backend.createWorkspace(donor, SLOT_NAME);
    await writeFile(join(workspace, "keep"), "kept");
    try {
      const refused = await rename(
        workspace,
        join(workspaces, SECOND_SLOT_NAME, "workspace"),
      ).catch((error: unknown) => error);
      expect(refused).toBeInstanceOf(Error);
      expect((refused as NodeJS.ErrnoException).code).toBe("EXDEV");
      // The tree never moved: it is still under the donor's slot, still bound to the donor.
      expect(await readFile(join(workspace, "keep"), "utf8")).toBe("kept");
      expect(await readBindings(workspaces)).toEqual({ [donor]: SLOT_NAME });
    } finally {
      await backend.removeWorkspaceTree(donor);
      leases.delete(donor);
    }
  },
  60_000,
);

// Kills: a quarantine that frees its slot while the parked tree's inodes still charge the
// slot's project. The project attribute rides the inode, not the directory the tree sits
// in: the rename into .quarantine changes the tree's location but never its project charge,
// which is why the hold record — not the slot's emptiness — is what excludes the slot.
slotAdoptionTest(
  "real quarantine keeps the parked tree's inodes charged to the slot project",
  async () => {
    const workspaces = provisionedWorkspaces;
    const project = provisionedProject;
    const slotDir = join(workspaces, SLOT_NAME);
    await requireSlotProjectAttrs(slotDir, project);
    const backend = makeBackend([{ name: SLOT_NAME, project }]);
    await mkdir(dependencyRoot, { recursive: true });
    const lease = "slot-quarantine-keeper";
    const parked = join(workspaces, ".quarantine", lease);
    leases.add(lease);
    const workspace = await backend.createWorkspace(lease, SLOT_NAME);
    await writeFile(join(workspace, "keep"), "kept");
    try {
      await backend.quarantineWorkspaceTree(lease);
      expect(await readFile(join(parked, "keep"), "utf8")).toBe("kept");
      expect(await stat(join(slotDir, "workspace")).catch(() => undefined)).toBeUndefined();
      // The renamed tree still reports the slot's project: the kernel keeps charging these
      // inodes to it, wherever the tree sits on the filesystem.
      await requireSlotProjectAttrs(parked, project);
      // The hold record excludes the slot from allocation until the purge proves removal.
      expect(await readHolds(workspaces)).toEqual({ [SLOT_NAME]: lease });
      expect(await readBindings(workspaces)).toEqual({});
    } finally {
      await backend.removeQuarantinedTree(lease);
      leases.delete(lease);
    }
    // The proven removal ends the hold and takes the tree: the slot is free for the next lease.
    expect(await readHolds(workspaces)).toEqual({});
    expect(await stat(parked).catch(() => undefined)).toBeUndefined();
  },
  60_000,
);

// Kills: an adoption under a two-project pool that renames the tree toward the admitted slot
// instead of following the donor's — the kernel refuses the cross-project move, and a design
// that renames anyway would hand the adopter a workspace the store never placed. The admitted
// slot only names the pool entry; placement follows the donor's slot, and the second project
// never sees the tree.
pairAdoptionTest(
  "real two-project backend adoption keeps the tree under the donor's project",
  async () => {
    const workspaces = provisionedWorkspaces;
    const project = provisionedProject;
    const slotDir = join(workspaces, SLOT_NAME);
    const secondDir = join(workspaces, SECOND_SLOT_NAME);
    await requireSlotProjectAttrs(slotDir, project);
    await requireSlotProjectAttrs(secondDir, secondProject);
    const quota = await readSlotProjectQuota(slotDir, project);
    if (quota?.hardBytes === undefined || quota.hardInodes === undefined)
      throw new Error(
        `slot ${slotDir} does not report enforced project quota for project ${String(project)}`,
      );
    const backend = makeBackend([
      { name: SLOT_NAME, project },
      { name: SECOND_SLOT_NAME, project: secondProject },
    ]);
    await mkdir(dependencyRoot, { recursive: true });
    const donor = "slot-pair-donor";
    const taker = "slot-pair-taker";
    leases.add(donor);
    leases.add(taker);
    const workspace = await backend.createWorkspace(donor, SLOT_NAME);
    await writeFile(join(workspace, "keep"), "kept");
    try {
      // The budget matches the donor's slot — the slot the tree stays in — and the admitted
      // slot is the other project's: placement follows the donor, not the admitted slot.
      const matching = {
        ...limits,
        diskGiB: quota.hardBytes / 1024 ** 3,
        inodes: quota.hardInodes,
      };
      expect(await backend.adoptWorkspaceTree(donor, taker, SECOND_SLOT_NAME, matching)).toBe(
        workspace,
      );
      expect(await readFile(join(workspace, "keep"), "utf8")).toBe("kept");
      expect(await readBindings(workspaces)).toEqual({ [taker]: SLOT_NAME });
      // The second slot never received a tree: no workspace directory, project untouched.
      expect(await stat(join(secondDir, "workspace")).catch(() => undefined)).toBeUndefined();
      await requireSlotProjectAttrs(secondDir, secondProject);
    } finally {
      await backend.removeWorkspaceTree(taker);
      await backend.removeWorkspaceTree(donor);
      leases.delete(taker);
      leases.delete(donor);
    }
  },
  60_000,
);

afterAll(async () => {
  if (!ready || !slotHandoverReady) return;
  // Only the first slot is guaranteed valid here: a missing second-project handover leaves
  // its id unparseable, and a cleanup pool cannot carry it. Every lease these tests bind
  // lives in the first slot, so that pool covers every tree the cleanup can find.
  const backend = makeBackend([{ name: SLOT_NAME, project: provisionedProject }]);
  for (const leaseId of leases) {
    try {
      await backend.removeWorkspaceTree(leaseId);
    } catch (error: unknown) {
      console.error(`slot adoption cleanup workspace ${leaseId} failed:`, error);
    }
    try {
      await backend.removeQuarantinedTree(leaseId);
    } catch (error: unknown) {
      console.error(`slot adoption cleanup quarantine ${leaseId} failed:`, error);
    }
  }
}, 120_000);
