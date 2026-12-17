import { expect, test } from "bun:test";
import { readFile } from "node:fs/promises";

import { cleanup, harness } from "./harness.js";

// Kills: Podman 4.9 mount option ordering or extra options reject a valid unit, or probe skips production isolation checks.
test("probe accepts Podman 4.9 mount tuples and validates the auto-userns unit", async () => {
  const state = await harness();
  try {
    expect(await state.backend.probe()).toEqual({
      available: true,
      detail: "rootless Podman with cgroup v2",
      storageLimit: "unenforced",
    });
    const argv = (await readFile(state.argvLog, "utf8")).split("\n");
    expect(argv).toContain("--image-volume=ignore");
    expect(argv).toContain("--entrypoint");
    expect(argv).toContain("--init");
    expect(argv).toContain("/proc/self/uid_map");
    expect(argv).toContain("/proc/self/gid_map");
    expect(argv).toContain("/proc/self/status");
    expect(argv).toContain("/proc/1/comm");
    expect(argv).toContain("cell-probe-fake-probe");
  } finally {
    await cleanup(state.root);
  }
});

// Kills: the probe's podman info bound is too short for a cold rootless start (several seconds).
test("tolerates a slow first podman info within the default probe bound", async () => {
  const state = await harness({ delayedInfo: true });
  try {
    expect((await state.backend.probe()).detail).not.toBe("Podman info timed out");
  } finally {
    await cleanup(state.root);
  }
}, 20_000);

// Kills: the probe trusting the inspection's tmpfs options when the runner applied no size limit,
// or clamped the size beyond one page of slack below the requested split.
test("reports a clear unavailable reason when the in-unit tmpfs size drifted", async () => {
  for (const tmpfsReportedSize of [4 * 1024 ** 3, 589_824 - 65_537]) {
    const state = await harness({ tmpfsReportedSize });
    try {
      const probe = await state.backend.probe();
      expect(probe.available).toBe(false);
      expect(probe.detail).toContain("probe tmpfs size for /tmp");
    } finally {
      await cleanup(state.root);
    }
  }
});

// Kills: rejecting the page-aligned split the kernel reports back for a correctly applied size,
// or accepting a size rounded further up than one page of slack.
test("accepts the page-rounded tmpfs size within one page of the split", async () => {
  for (const tmpfsReportedSize of [589_824, 589_824 + 65_536]) {
    const state = await harness({ tmpfsReportedSize });
    try {
      expect((await state.backend.probe()).available).toBe(true);
    } finally {
      await cleanup(state.root);
    }
  }
  const over = await harness({ tmpfsReportedSize: 589_824 + 65_537 });
  try {
    const probe = await over.backend.probe();
    expect(probe.available).toBe(false);
    expect(probe.detail).toContain("probe tmpfs size for /tmp");
  } finally {
    await cleanup(over.root);
  }
});

// Kills: the probe trusting the inspection's nr_inodes option when the runner applied no inode
// cap (an uncapped tmpfs reports a RAM-derived total) or a different one, or skipping df -i.
test("reports a clear unavailable reason when the in-unit tmpfs inode cap drifted", async () => {
  for (const tmpfsReportedInodes of [1_000_000, 2047, 2049]) {
    const state = await harness({ tmpfsReportedInodes });
    try {
      const probe = await state.backend.probe();
      expect(probe.available).toBe(false);
      expect(probe.detail).toContain("probe tmpfs inodes for /tmp");
      expect(probe.detail).toContain("expected the split 2048");
    } finally {
      await cleanup(state.root);
    }
  }
  const state = await harness();
  try {
    expect((await state.backend.probe()).available).toBe(true);
    const argv = (await readFile(state.argvLog, "utf8")).split("\n");
    expect(argv).toContain("-i");
    expect(argv).toContain(
      "/tmp:rw,noexec,nosuid,nodev,mode=1777,uid=1000,gid=1000,size=589824,nr_inodes=2048",
    );
  } finally {
    await cleanup(state.root);
  }
});

// Kills: a Podman management operation can hang indefinitely without a named timeout result.
test("reports a clear timeout when Podman info exceeds its management deadline", async () => {
  const state = await harness({ delayedInfo: true, probeInfoTimeoutMs: 1_000 });
  try {
    expect(await state.backend.probe()).toEqual({
      available: false,
      detail: "Podman info timed out",
    });
  } finally {
    await cleanup(state.root);
  }
}, 10_000);

// Kills: the probe reports a Podman runner available when the --init executable is missing.
test("reports a clear unavailable reason when Podman init cannot run", async () => {
  const state = await harness({ initMissing: true });
  try {
    const probe = await state.backend.probe();
    expect(probe.available).toBe(false);
    expect(probe.detail).toContain("Podman --init is unavailable");
  } finally {
    await cleanup(state.root);
  }
});
