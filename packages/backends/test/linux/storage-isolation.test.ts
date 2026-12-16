import { expect, test } from "bun:test";
import { readFile } from "node:fs/promises";

import {
  SLOT_QUOTA_REQUIRED_DETAIL,
  STORAGE_ISOLATION_REQUIRED_DETAIL,
  type StorageProber,
} from "#linux-backend";

import { cleanup, fakeStorageProber, harness, rejectionReason } from "./harness.js";

const sharedDevices = { workspaces: 1n, "dependency-cache": 1n, "podman/root": 1n };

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
    workspaceSlots: ["slot-0", "slot-1"],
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
