import { backendsForPlatform } from "@cell/backends";
import { expect, test } from "bun:test";
import { readFile } from "node:fs/promises";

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
  const unconfigured = await harness();
  try {
    await unconfigured.backend.createUnit({
      leaseId: "unit-noslice",
      kind: "check",
      limits,
      image,
    });
    const argv = (await readFile(unconfigured.argvLog, "utf8")).trimEnd().split("\n");
    expect(argv).not.toContain("--cgroup-parent");
  } finally {
    await cleanup(unconfigured.root);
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

// Kills: a construction with empty allowlists probes as configured instead of reporting itself unconfigured.
test("labels empty allowlists as unconfigured in the probe reason", async () => {
  const [defaultBackend] = backendsForPlatform("linux");
  expect(await defaultBackend?.probe()).toEqual({
    available: false,
    detail: "the backend allowlists are unconfigured",
  });
  const state = await harness({ unconfigured: true });
  try {
    expect(await state.backend.probe()).toEqual({
      available: false,
      detail: "the backend allowlists are unconfigured",
    });
  } finally {
    await cleanup(state.root);
  }
});
