import { expect, test } from "bun:test";
import { mkdir, readdir, readFile } from "node:fs/promises";
import { join } from "node:path";

import { cleanup, harness, image, limits, rejectionReason } from "./harness.js";

// Kills: the backend accepts a cgroup parent that is not a systemd slice name and forwards it to Podman argv.
test("rejects a cgroup parent that is not a systemd slice name", async () => {
  for (const cgroupParent of [
    "",
    "cell",
    "cell.slice.slice",
    "cell.slice ",
    "../cell.slice",
    "ce ll.slice",
    "cell.slice\n",
  ]) {
    expect(await rejectionReason(harness({ cgroupParent }))).toContain(
      "cgroup parent must be a systemd slice name",
    );
  }
});

// Kills: a configured cgroup parent is dropped from create argv, or the flag leaks into an unconfigured construction.
test("passes the configured cgroup parent to Podman create and omits it by default", async () => {
  const configured = await harness({ cgroupParent: "cell.slice" });
  try {
    await configured.backend.createUnit({ leaseId: "unit-slice", kind: "check", limits, image });
    const argv = (await readFile(configured.argvLog, "utf8")).trimEnd().split("\n");
    expect(argv).toContain("--cgroup-parent");
    expect(argv[argv.indexOf("--cgroup-parent") + 1]).toBe("cell.slice");
  } finally {
    await cleanup(configured.root);
  }
  const withoutSlice = await harness();
  try {
    await withoutSlice.backend.createUnit({
      leaseId: "unit-noslice",
      kind: "check",
      limits,
      image,
    });
    const argv = (await readFile(withoutSlice.argvLog, "utf8")).trimEnd().split("\n");
    expect(argv).not.toContain("--cgroup-parent");
  } finally {
    await cleanup(withoutSlice.root);
  }
});

// Kills: the probe creates its probe unit outside the configured cgroup parent.
test("creates the probe unit under the configured cgroup parent", async () => {
  const state = await harness({ cgroupParent: "cell.slice" });
  try {
    const probe = await state.backend.probe();
    expect(probe.available, probe.detail).toBe(true);
    const argv = (await readFile(state.argvLog, "utf8")).trimEnd().split("\n");
    expect(argv).toContain("--cgroup-parent");
    expect(argv[argv.indexOf("--cgroup-parent") + 1]).toBe("cell.slice");
  } finally {
    await cleanup(state.root);
  }
});

// Kills: the probe trusts --cgroup-parent without reading the unit's cgroup, or rejects a unit that is under the slice.
test("probe verifies the unit cgroup under the configured slice", async () => {
  const state = await harness({ cgroupParent: "cell.slice" });
  try {
    const probe = await state.backend.probe();
    expect(probe.available, probe.detail).toBe(true);
    const argv = (await readFile(state.argvLog, "utf8")).trimEnd().split("\n");
    expect(argv).toContain("/proc/self/cgroup");
  } finally {
    await cleanup(state.root);
  }
});

// Kills: the probe reports available when the unit's cgroup does not actually sit under the configured slice.
test("probe reports unavailable when the cgroup parent did not take effect", async () => {
  const state = await harness({ cgroupParent: "cell.slice", cgroupParentApplied: false });
  try {
    const probe = await state.backend.probe();
    expect(probe.available).toBe(false);
    expect(probe.detail).toContain("expected the unit's cgroup under cell.slice");
    const argv = (await readFile(state.argvLog, "utf8")).trimEnd().split("\n");
    expect(argv).toContain("/proc/self/cgroup");
  } finally {
    await cleanup(state.root);
  }
});

// Kills: a Podman refusal of a missing cgroup parent slice is hidden or retried without the parent.
test("surfaces a Podman refusal of a missing cgroup parent slice", async () => {
  const state = await harness({ cgroupParent: "missing.slice", sliceMissing: true });
  try {
    expect(
      await rejectionReason(
        state.backend.createUnit({ leaseId: "unit-missing", kind: "check", limits, image }),
      ),
    ).toContain('cgroup parent "missing.slice" does not exist');
    const argv = (await readFile(state.argvLog, "utf8")).trimEnd().split("\n");
    expect(argv).toContain("--cgroup-parent");
  } finally {
    await cleanup(state.root);
  }
});

// Kills: leaving the workspace that an unslotted create made when Podman refuses the create.
test("a refused unslotted create removes the workspace it made", async () => {
  const state = await harness({
    cgroupParent: "missing.slice",
    sliceMissing: true,
    workspaceSync: true,
  });
  try {
    await mkdir(join(state.root, "workspaces"), { recursive: true });
    expect(
      await rejectionReason(
        state.backend.createUnit({ leaseId: "unit-missing", kind: "check", limits, image }),
      ),
    ).toContain('cgroup parent "missing.slice" does not exist');
    expect(await readdir(join(state.root, "workspaces"))).toEqual([]);
  } finally {
    await cleanup(state.root);
  }
});
