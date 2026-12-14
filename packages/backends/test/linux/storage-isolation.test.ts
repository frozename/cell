import { expect, test } from "bun:test";
import { readFile } from "node:fs/promises";

import { STORAGE_ISOLATION_REQUIRED_DETAIL } from "#linux-backend";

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
