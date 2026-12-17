import { expect, test } from "bun:test";
import { mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";

import {
  SLOT_QUOTA_REQUIRED_DETAIL,
  type SlotProjectAttrs,
  type SlotProjectQuota,
  STORAGE_ISOLATION_REQUIRED_DETAIL,
  type StorageProber,
} from "#linux-backend";

import { cleanup, fakeStorageProber, harness, rejectionReason } from "./harness.js";

const sharedDevices = { workspaces: 1n, "dependency-cache": 1n, "podman/root": 1n };

const enforcedLimits: SlotProjectQuota = {
  hardBytes: 1_073_741_824,
  hardInodes: 4096,
};

/** A prober whose slot directories carry the given attributes verbatim, under enforced quota. */
function attrsProber(attrs: SlotProjectAttrs | undefined): StorageProber {
  return {
    device: (): Promise<bigint> => Promise.resolve(1n),
    projectQuotaActive: (): Promise<boolean> => Promise.resolve(true),
    slotProjectAttrs: (): Promise<SlotProjectAttrs | undefined> => Promise.resolve(attrs),
    slotQuota: (): Promise<SlotProjectQuota | undefined> => Promise.resolve(enforcedLimits),
  };
}

// Kills: the probe omits storageLimit, or fails to report a shared filesystem without quota as unenforced.
test("reports unenforced storage when all roots share one filesystem", async () => {
  const state = await harness();
  try {
    expect(await state.backend.probe()).toEqual({
      available: true,
      detail: "rootless Podman with cgroup v2",
      storageLimit: "unenforced",
    });
  } finally {
    await cleanup(state.root);
  }
});

// Kills: workspace and cache roots on a device other than the storage root are not reported separated.
test("reports separated storage when workspace and cache roots sit on another device", async () => {
  const state = await harness({
    internals: {
      storageProber: fakeStorageProber({
        workspaces: 2n,
        "dependency-cache": 2n,
        "podman/root": 1n,
      }),
    },
  });
  try {
    expect(await state.backend.probe()).toEqual({
      available: true,
      detail: "rootless Podman with cgroup v2",
      storageLimit: "separated",
    });
  } finally {
    await cleanup(state.root);
  }
});

// Kills: enforced project quota on both roots is reported as unenforced or separated instead.
test("reports enforced storage when project quota is active on both roots", async () => {
  const state = await harness({
    internals: {
      storageProber: fakeStorageProber(sharedDevices, ["workspaces", "dependency-cache"]),
    },
  });
  try {
    expect(await state.backend.probe()).toEqual({
      available: true,
      detail: "rootless Podman with cgroup v2",
      storageLimit: "enforced",
    });
  } finally {
    await cleanup(state.root);
  }
});

// Kills: project quota on only the workspace root also counts the cache root as enforced.
test("reports unenforced when quota covers only the workspace root", async () => {
  const state = await harness({
    internals: { storageProber: fakeStorageProber(sharedDevices, ["workspaces"]) },
  });
  try {
    expect(await state.backend.probe()).toEqual({
      available: true,
      detail: "rootless Podman with cgroup v2",
      storageLimit: "unenforced",
    });
  } finally {
    await cleanup(state.root);
  }
});

// Kills: a layout that moves only the workspace root off the storage device reports separated.
test("reports unenforced when only the workspace root is on another device", async () => {
  const state = await harness({
    internals: {
      storageProber: fakeStorageProber({
        workspaces: 2n,
        "dependency-cache": 1n,
        "podman/root": 1n,
      }),
    },
  });
  try {
    expect(await state.backend.probe()).toEqual({
      available: true,
      detail: "rootless Podman with cgroup v2",
      storageLimit: "unenforced",
    });
  } finally {
    await cleanup(state.root);
  }
});

// Kills: a configured slot pool running leases without enforced project quota on the slot directories.
test("refuses a slot pool without enforced project quota", async () => {
  const state = await harness({
    workspaceSlots: ["slot-0", "slot-1"],
    internals: { storageProber: fakeStorageProber(sharedDevices) },
  });
  try {
    expect(await state.backend.probe()).toEqual({
      available: false,
      detail: SLOT_QUOTA_REQUIRED_DETAIL,
      storageLimit: "unenforced",
    });
    // The refusal happens before any probe unit is created.
    expect((await readFile(state.argvLog, "utf8")).split("\n")).not.toContain("create");
  } finally {
    await cleanup(state.root);
  }
});

// Kills: enforced quota on the workspace and cache roots counted as covering a slot directory the quota misses.
test("refuses a slot pool when project quota misses a slot directory", async () => {
  const missesSlot: StorageProber = {
    device: (): Promise<bigint> => Promise.resolve(1n),
    projectQuotaActive: (path): Promise<boolean> => Promise.resolve(!path.endsWith("/slot-1")),
    slotProjectAttrs: (): Promise<SlotProjectAttrs | undefined> => Promise.resolve(undefined),
    slotQuota: (): Promise<SlotProjectQuota | undefined> => Promise.resolve(undefined),
  };
  const state = await harness({
    workspaceSlots: ["slot-0", "slot-1"],
    internals: { storageProber: missesSlot },
  });
  try {
    expect(await state.backend.probe()).toEqual({
      available: false,
      detail: SLOT_QUOTA_REQUIRED_DETAIL,
      storageLimit: "unenforced",
    });
  } finally {
    await cleanup(state.root);
  }
});

// Kills: an enforced slot pool being refused as unenforced or probed without its storage limit.
test("accepts a slot pool under enforced project quota", async () => {
  const state = await harness({
    workspaceSlots: [
      { name: "slot-0", project: 101 },
      { name: "slot-1", project: 102 },
    ],
    internals: {
      storageProber: fakeStorageProber(sharedDevices, ["workspaces", "dependency-cache"], {
        hardBytes: 1_073_741_824,
        hardInodes: 4096,
      }),
    },
  });
  try {
    // Provisioning creates the slot directories; the probe verifies each one exists.
    await mkdir(join(state.root, "workspaces", "slot-0"), { recursive: true });
    await mkdir(join(state.root, "workspaces", "slot-1"), { recursive: true });
    expect(await state.backend.probe()).toEqual({
      available: true,
      detail: "rootless Podman with cgroup v2",
      storageLimit: "enforced",
    });
  } finally {
    await cleanup(state.root);
  }
});

// Kills: a slot without a configured project id being probed as quota-verified.
test("refuses a slot pool whose slot has no configured project id", async () => {
  const state = await harness({
    workspaceSlots: [{ name: "slot-0", project: 101 }, "slot-1"],
    internals: {
      storageProber: fakeStorageProber(sharedDevices, ["workspaces", "dependency-cache"], {
        hardBytes: 1_073_741_824,
        hardInodes: 4096,
      }),
    },
  });
  try {
    await mkdir(join(state.root, "workspaces", "slot-0"), { recursive: true });
    expect(await state.backend.probe()).toEqual({
      available: false,
      detail: "storage isolation required: workspace slot slot-1 has no configured project id",
      storageLimit: "enforced",
    });
  } finally {
    await cleanup(state.root);
  }
});

// Kills: a missing slot directory accepted because an ancestor carries enforced quota.
test("refuses a slot pool whose slot directory is missing", async () => {
  const state = await harness({
    workspaceSlots: [
      { name: "slot-0", project: 101 },
      { name: "slot-1", project: 102 },
    ],
    internals: {
      storageProber: fakeStorageProber(sharedDevices, ["workspaces", "dependency-cache"], {
        hardBytes: 1_073_741_824,
        hardInodes: 4096,
      }),
    },
  });
  try {
    // Neither slot directory was provisioned; the mount-level gate still sees enforced quota.
    expect(await state.backend.probe()).toEqual({
      available: false,
      detail: "storage isolation required: workspace slot slot-0 directory is missing",
      storageLimit: "enforced",
    });
  } finally {
    await cleanup(state.root);
  }
});

// Kills: a slot whose project quota limits cannot be read being accepted as verified.
test("refuses a slot pool whose slot quota limits cannot be verified", async () => {
  const state = await harness({
    workspaceSlots: [
      { name: "slot-0", project: 101 },
      { name: "slot-1", project: 102 },
    ],
    internals: {
      storageProber: fakeStorageProber(sharedDevices, ["workspaces", "dependency-cache"]),
    },
  });
  try {
    await mkdir(join(state.root, "workspaces", "slot-0"), { recursive: true });
    await mkdir(join(state.root, "workspaces", "slot-1"), { recursive: true });
    expect(await state.backend.probe()).toEqual({
      available: false,
      detail:
        "storage isolation required: workspace slot slot-0 has no verified project quota limits",
      storageLimit: "enforced",
    });
  } finally {
    await cleanup(state.root);
  }
});

// Kills: a slot whose parent chain reaches an untagged directory only on another filesystem — a
// dedicated quota mount tagged at its root, say — refused with the generic missing-limits detail.
// The same-filesystem rule is why the limits are missing, so the refusal names it.
test("refuses a slot whose parent chain reaches an untagged directory on another filesystem", async () => {
  const crossDeviceProber: StorageProber = {
    device: (path): Promise<bigint> => Promise.resolve(path.includes("slot-0") ? 1n : 2n),
    projectQuotaActive: (): Promise<boolean> => Promise.resolve(true),
    slotProjectAttrs: (directory, project): Promise<SlotProjectAttrs> =>
      Promise.resolve(
        directory.includes("slot-0")
          ? { projectId: project, projectInherit: true }
          : { projectId: 0, projectInherit: false },
      ),
    slotQuota: (): Promise<SlotProjectQuota | undefined> => Promise.resolve(undefined),
  };
  const state = await harness({
    workspaceSlots: [{ name: "slot-0", project: 101 }],
    internals: { storageProber: crossDeviceProber },
  });
  try {
    await mkdir(join(state.root, "workspaces", "slot-0"), { recursive: true });
    expect(await state.backend.probe()).toEqual({
      available: false,
      detail:
        "storage isolation required: workspace slot slot-0 has no verified project quota limits: its parent chain does not reach an untagged directory on the same filesystem",
      storageLimit: "enforced",
    });
  } finally {
    await cleanup(state.root);
  }
});

// Kills: a zero hard limit — xfs_quota and setquota spell "no limit" as 0 — verified as a real
// limit by an injected prober reporting the raw numbers.
test("refuses a slot pool whose slot reports a zero hard limit", async () => {
  const zeroLimits: StorageProber = {
    device: (): Promise<bigint> => Promise.resolve(1n),
    projectQuotaActive: (): Promise<boolean> => Promise.resolve(true),
    slotProjectAttrs: (_directory, project): Promise<SlotProjectAttrs> =>
      Promise.resolve({ projectId: project, projectInherit: true }),
    slotQuota: (): Promise<SlotProjectQuota | undefined> =>
      Promise.resolve({
        hardBytes: 0,
        hardInodes: 4096,
      }),
  };
  const state = await harness({
    workspaceSlots: [{ name: "slot-0", project: 101 }],
    internals: { storageProber: zeroLimits },
  });
  try {
    await mkdir(join(state.root, "workspaces", "slot-0"), { recursive: true });
    expect(await state.backend.probe()).toEqual({
      available: false,
      detail:
        "storage isolation required: workspace slot slot-0 has no verified project quota limits",
      storageLimit: "enforced",
    });
  } finally {
    await cleanup(state.root);
  }
});

// Kills: a slot directory tagged with another project passing verification.
test("refuses a slot pool whose slot directory carries another project", async () => {
  const state = await harness({
    workspaceSlots: [{ name: "slot-0", project: 101 }],
    internals: { storageProber: attrsProber({ projectId: 102, projectInherit: true }) },
  });
  try {
    await mkdir(join(state.root, "workspaces", "slot-0"), { recursive: true });
    expect(await state.backend.probe()).toEqual({
      available: false,
      detail: "storage isolation required: workspace slot slot-0 is not in project 101",
      storageLimit: "enforced",
    });
  } finally {
    await cleanup(state.root);
  }
});

// Kills: an untagged slot directory (project ID 0) passing verification.
test("refuses a slot pool whose slot directory carries no project", async () => {
  const state = await harness({
    workspaceSlots: [{ name: "slot-0", project: 101 }],
    internals: { storageProber: attrsProber({ projectId: 0, projectInherit: true }) },
  });
  try {
    await mkdir(join(state.root, "workspaces", "slot-0"), { recursive: true });
    expect(await state.backend.probe()).toEqual({
      available: false,
      detail: "storage isolation required: workspace slot slot-0 is not in project 101",
      storageLimit: "enforced",
    });
  } finally {
    await cleanup(state.root);
  }
});

// Kills: a slot directory in the right project but without the inherit flag passing verification.
test("refuses a slot pool whose slot directory lacks the project inherit flag", async () => {
  const state = await harness({
    workspaceSlots: [{ name: "slot-0", project: 101 }],
    internals: { storageProber: attrsProber({ projectId: 101, projectInherit: false }) },
  });
  try {
    await mkdir(join(state.root, "workspaces", "slot-0"), { recursive: true });
    expect(await state.backend.probe()).toEqual({
      available: false,
      detail: "storage isolation required: workspace slot slot-0 lacks the project inherit flag",
      storageLimit: "enforced",
    });
  } finally {
    await cleanup(state.root);
  }
});

// Kills: a slot whose project attributes cannot be read passing verification.
test("refuses a slot pool whose slot project attributes cannot be read", async () => {
  const state = await harness({
    workspaceSlots: [{ name: "slot-0", project: 101 }],
    internals: { storageProber: attrsProber(undefined) },
  });
  try {
    await mkdir(join(state.root, "workspaces", "slot-0"), { recursive: true });
    expect(await state.backend.probe()).toEqual({
      available: false,
      detail:
        "storage isolation required: workspace slot slot-0 has no readable project attributes",
      storageLimit: "enforced",
    });
  } finally {
    await cleanup(state.root);
  }
});

// Kills: required storage isolation still probes a unit on a shared filesystem or hides the refusal reason.
test("refuses a shared filesystem when storage isolation is required", async () => {
  const state = await harness({ storageIsolation: "required" });
  try {
    expect(await state.backend.probe()).toEqual({
      available: false,
      detail: STORAGE_ISOLATION_REQUIRED_DETAIL,
      storageLimit: "unenforced",
    });
    const argv = (await readFile(state.argvLog, "utf8")).split("\n");
    expect(argv).toContain("info");
    expect(argv).not.toContain("create");
  } finally {
    await cleanup(state.root);
  }
});

// Kills: required storage isolation refuses a separated or enforced layout.
test("accepts separated or enforced layouts when storage isolation is required", async () => {
  for (const [storageProber, storageLimit] of [
    [fakeStorageProber({ workspaces: 2n, "dependency-cache": 2n, "podman/root": 1n }), "separated"],
    [fakeStorageProber(sharedDevices, ["workspaces", "dependency-cache"]), "enforced"],
  ] as const) {
    const state = await harness({ storageIsolation: "required", internals: { storageProber } });
    try {
      expect(await state.backend.probe()).toEqual({
        available: true,
        detail: "rootless Podman with cgroup v2",
        storageLimit,
      });
    } finally {
      await cleanup(state.root);
    }
  }
});

// Kills: an invalid storageIsolation value is silently accepted at construction.
test("rejects an unknown storageIsolation value", async () => {
  expect(await rejectionReason(harness({ storageIsolation: "bogus" as never }))).toContain(
    "storage isolation must be report or required",
  );
});

// Kills: an unrelated unavailable probe gains a storageLimit key or loses its detail.
test("omits storageLimit on an unrelated unavailable probe", async () => {
  const state = await harness({ initMissing: true });
  try {
    const probe = await state.backend.probe();
    expect(probe.available).toBe(false);
    expect(probe.detail).toContain("Podman --init is unavailable");
    expect("storageLimit" in probe).toBe(false);
  } finally {
    await cleanup(state.root);
  }
});
