import { expect, test } from "bun:test";
import { readFile } from "node:fs/promises";

import { cleanup, harness, image, limits } from "./harness.js";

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
    expect(argv).toContain("cell.probe-fake-probe");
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
}, 30_000);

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
}, 30_000);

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
      "o=uid=0,gid=0,mode=1777,noexec,nosuid,nodev,size=589824,nr_inodes=2048",
    );
  } finally {
    await cleanup(state.root);
  }
}, 30_000);

// Kills: the probe trusting the inspection when the unit sees a tmpfs without noexec, or a tmpfs
// root the sandbox user does not own with the expected mode.
test("reports a clear unavailable reason when the in-unit tmpfs mount drifted", async () => {
  const cases = [
    [{ tmpfsMountOptions: "rw,nosuid,nodev,relatime" }, "probe tmpfs mount for /tmp"],
    [{ tmpfsRootStat: "/tmp 1777 0 0" }, "probe tmpfs owner for /tmp"],
    [{ tmpfsRootStat: "/tmp 755 1000 1000" }, "probe tmpfs owner for /tmp"],
  ] as const;
  for (const [settings, detail] of cases) {
    const state = await harness(settings);
    try {
      const probe = await state.backend.probe();
      expect(probe.available).toBe(false);
      expect(probe.detail).toContain(detail);
    } finally {
      await cleanup(state.root);
    }
  }
}, 30_000);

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

// Kills: assuming invocation support from Podman info, or applying the gate despite a failed probe.
test("reports unavailable invocation isolation and starts gated kinds without the gate", async () => {
  const state = await harness({ cleanupToolMissing: true });
  try {
    const probe = await state.backend.probe();
    expect(probe.available).toBe(true);
    expect(probe.detail).toContain("invocation isolation unavailable");
    const leaseId = "probe-fallback";
    await state.backend.createUnit({ leaseId, kind: "terminal", limits, image });
    await state.backend.startUnit(leaseId);
    const result = await state.backend.execUnit({
      leaseId,
      execId: "plain",
      argv: ["tool"],
      cwd: ".",
      env: {},
      stdin: null,
      limits,
      signal: new AbortController().signal,
    });
    expect(result.code).toBe(0);
    expect(await state.backend.stopInvocation(leaseId, "plain")).toBe("proven");
    const log = await readFile(state.argvLog, "utf8");
    expect(log).toContain("\ncell-exec\n");
    expect(log).toMatch(/\ncell-exec\ncell-metrics-[^\n]+\n\ntool\n/);
    expect(log).toContain("\nstop\n");
  } finally {
    await cleanup(state.root);
  }
});

// Kills: running the gated probe even though the host does not provide its ptrace policy.
test("reports the host ptrace requirement before running the gated probe", async () => {
  const state = await harness();
  try {
    await Bun.write(`${state.root}/ptrace-scope`, "0\n");
    const probe = await state.backend.probe();
    expect(probe.available).toBe(true);
    expect(probe.detail).toContain("ptrace_scope");
    expect(await readFile(state.argvLog, "utf8")).not.toContain("cell-probe-boundary");
  } finally {
    await cleanup(state.root);
  }
});
