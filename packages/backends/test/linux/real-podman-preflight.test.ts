import { expect, test } from "bun:test";

import {
  type PreflightProbe,
  realPodmanGate,
  realPodmanMode,
  realPodmanPreconditionFailures,
} from "../linux-real/preflight.js";

const uid = 1000;
const service = `user@${String(uid)}.service`;
const delegationPath = `/sys/fs/cgroup/user.slice/user-${String(uid)}.slice/${service}/cgroup.controllers`;

function probe(overrides: Partial<PreflightProbe> = {}): PreflightProbe {
  const files = new Map<string, string>([
    ["/sys/fs/cgroup/cgroup.controllers", "cpuset cpu io memory pids"],
    [delegationPath, "cpuset cpu io memory pids"],
  ]);
  const present = new Set(["/sys/fs/cgroup/cgroup.controllers", "/run/user/1000/bus"]);
  const executables = new Set(["/usr/bin/podman"]);
  return {
    platform: "linux",
    uid: 1000,
    umask: 0o022,
    readText: (path) => files.get(path),
    exists: (path) => present.has(path),
    isExecutable: (path) => executables.has(path),
    ...overrides,
  };
}

// Kills: an opt-in value or the CI flag that wrongly enables local skipping.
test("local mode requires the explicit opt-in outside CI", () => {
  expect(realPodmanMode({})).toBe("required");
  expect(realPodmanMode({ CELL_REAL_PODMAN: "local" })).toBe("local");
  expect(realPodmanMode({ CELL_REAL_PODMAN: "local", CI: "true" })).toBe("required");
  expect(realPodmanMode({ CELL_REAL_PODMAN: "yes" })).toBe("required");
});

// Kills: a provisioned host reported as missing a precondition.
test("a provisioned Linux host reports no precondition failures", () => {
  expect(realPodmanPreconditionFailures(probe())).toEqual([]);
});

// Kills: a delegation file read without naming the missing controller.
test("a missing delegated controller is named", () => {
  const failures = realPodmanPreconditionFailures(
    probe({ readText: (path) => (path === delegationPath ? "memory pids" : undefined) }),
  );
  expect(failures).toEqual([`cgroup delegation: ${service} lacks cpu`]);
});

// Kills: a private umask reported as fine, or an ordinary umask reported as private.
test("umask 0077 is named while 0002 passes", () => {
  expect(realPodmanPreconditionFailures(probe({ umask: 0o077 }))).toEqual([
    "umask: 0077 masks group/other read or execute bits that fixtures require (expected 0022 or less)",
  ]);
  expect(realPodmanPreconditionFailures(probe({ umask: 0o002 }))).toEqual([]);
});

// Kills: an unreadable delegation file reported as satisfied or naming fewer than every required controller.
test("an unreadable delegation file names every required controller", () => {
  expect(realPodmanPreconditionFailures(probe({ readText: () => undefined }))).toEqual([
    `cgroup delegation: ${service} lacks cpu, memory, pids`,
  ]);
});

// Kills: missing podman, cgroup v2 or the session bus collapsing into one unnamed crash.
test("missing podman, cgroup v2 and the bus are each named", () => {
  expect(
    realPodmanPreconditionFailures(probe({ exists: () => false, isExecutable: () => false })),
  ).toEqual([
    "podman: /usr/bin/podman is not executable",
    "cgroup v2: /sys/fs/cgroup/cgroup.controllers missing",
    "runtime: /run/user/1000/bus missing",
  ]);
});

// Kills: checking Linux paths before the platform gate, so a non-Linux host reports paths instead of the platform.
test("a non-Linux platform reports only the platform failure", () => {
  expect(realPodmanPreconditionFailures(probe({ platform: "darwin" }))).toEqual([
    "platform: real Podman suite requires Linux (found darwin)",
  ]);
});

// Kills: a gate that skips or passes when it must fail closed.
test("the gate rejects an unprovisioned host in required mode", () => {
  expect(realPodmanGate({}, probe({ platform: "darwin" }))).rejects.toThrow(
    /^real Podman preflight failed \(required\):\nplatform: /,
  );
});

// Kills: a gate that fails closed even on a fully provisioned host.
test("the gate passes a provisioned host", async () => {
  expect(await realPodmanGate({}, probe())).toBe(true);
});

// Kills: the local opt-in treated as required, so an unprovisioned dev host fails instead of skipping.
test("the gate returns false for a local opt-in on an unprovisioned host", async () => {
  expect(await realPodmanGate({ CELL_REAL_PODMAN: "local" }, probe({ platform: "darwin" }))).toBe(
    false,
  );
});
