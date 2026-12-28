import { expect, test } from "bun:test";
import { readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { type LinuxBackendInternals, podmanCreateArgv } from "#linux-backend";

import { fakeCalls, verb } from "./fake-calls.js";
import { PROBE_UNIT } from "./fake-inspection.js";
import { cleanup, harness, image, limits } from "./harness.js";
import { installedProfile, shippedProfile } from "./seccomp-model.js";

type Settings = NonNullable<Parameters<typeof harness>[0]>;
type Dialect = NonNullable<LinuxBackendInternals["dialect"]>;

const AVAILABLE = "rootless Podman with cgroup v2";
const unit = PROBE_UNIT;
const engine = { seccompProfiles: true, ociRuntime: "crun" } as const;

async function checkBuild(root: string): Promise<{ readonly path: string; content: string }> {
  const { content, digest } = installedProfile(await shippedProfile("check-build"));
  return { path: join(root, "seccomp", `check-build-${digest}.json`), content };
}

// Kills: a probe unit created without the runtime or the profile lease units get, so that the
// probe would prove a unit no lease runs as; or a probe that reports the options in its detail.
test("the probe creates its unit with the runtime and the check-build profile", async () => {
  const state = await harness({ dependencyOptions: engine });
  try {
    expect(await state.backend.probe()).toEqual({
      available: true,
      detail: AVAILABLE,
      storageLimit: "unenforced",
    });
    const created = (await fakeCalls(state.argvLog)).find((argv) => verb(argv) === "create");
    expect(created?.slice(0, 5)).toEqual(["--runtime", "crun", "create", "--name", unit]);
    const after = (created?.indexOf("--security-opt=no-new-privileges") ?? -1) + 1;
    expect(created?.[after]).toBe(`--security-opt=seccomp=${(await checkBuild(state.root)).path}`);
  } finally {
    await cleanup(state.root);
  }
});

// Kills: a probe that passes when Podman did not record the profile on its unit, recorded
// another one, recorded a second one beside it, or the kernel reports no filter in force inside
// it; or when the unit runs under a runtime other than the configured one.
test.each([
  [
    "no seccomp option",
    { badInspection: "seccomp-absent" },
    "probe seccomp profile: observed none, expected the shipped check-build profile",
  ],
  [
    "another seccomp profile",
    { badInspection: "seccomp-other" },
    "probe seccomp profile: observed another profile, expected the shipped check-build profile",
  ],
  [
    "a second seccomp profile",
    { badInspection: "seccomp-extra" },
    "probe seccomp profile: observed more than one profile, expected the shipped check-build profile",
  ],
  ["no seccomp filter", { seccompMode: 0 }, "probe seccomp mode: observed 0, expected 2"],
  ["strict seccomp", { seccompMode: 1 }, "probe seccomp mode: observed 1, expected 2"],
  [
    "another runtime",
    { badInspection: "runtime" },
    "probe OCI runtime: observed runc, expected crun",
  ],
] as const)("the probe is unavailable when its unit shows %s", async (_case, settings, detail) => {
  const state = await harness({ ...settings, dependencyOptions: engine });
  try {
    expect(await state.backend.probe()).toEqual({ available: false, detail });
  } finally {
    await cleanup(state.root);
  }
});

// Kills: a probe that starts refusing a host for its seccomp mode, its recorded profile or its
// runtime when the backend was given neither option: that host runs as it did before.
test.each([
  { badInspection: "seccomp-absent" },
  { badInspection: "seccomp-other" },
  { badInspection: "seccomp-extra" },
  { badInspection: "runtime" },
  { seccompMode: 0 },
] as const)("with no engine option the probe still accepts a unit with %p", async (settings) => {
  const state = await harness(settings);
  try {
    expect(await state.backend.probe()).toMatchObject({ available: true, detail: AVAILABLE });
  } finally {
    await cleanup(state.root);
  }
});

// Kills: profiles written once per process and never checked again, so that a profile lost or
// edited on disk stays that way while the probe keeps passing and creates keep failing or, worse,
// run under the edited file.
test("each probe puts back a missing or altered profile", async () => {
  // workspaceSync makes the fake remove the probe workspace, so that a second probe can run.
  const state = await harness({
    workspaceSync: true,
    dependencyOptions: { seccompProfiles: true },
  });
  try {
    const { path, content } = await checkBuild(state.root);
    expect((await state.backend.probe()).available).toBe(true);
    expect(await Bun.file(path).exists()).toBe(true);
    await writeFile(path, '{"defaultAction":"SCMP_ACT_ALLOW"}\n');
    expect((await state.backend.probe()).available).toBe(true);
    expect(await readFile(path, "utf8")).toBe(content);
    await rm(path);
    expect((await state.backend.probe()).available).toBe(true);
    expect(await readFile(path, "utf8")).toBe(content);
  } finally {
    await cleanup(state.root);
  }
});

interface Recorded {
  readonly purposes: string[];
  readonly outcomes: boolean[];
  /** What the probe told the dialect, in the order it did. */
  readonly order: string[];
}

/** A dialect whose start argv, failures and verdict are recognisably its own, unlike Podman's. */
function marked(problem?: string): { readonly dialect: Dialect; readonly seen: Recorded } {
  const seen: Recorded = { purposes: [], outcomes: [], order: [] };
  const dialect: Dialect = {
    prepare: (purpose) => {
      seen.purposes.push(purpose);
      seen.order.push("prepared");
      return Promise.resolve();
    },
    createArgv: (spec) => podmanCreateArgv(spec),
    startArgv: (container) => ["start", "--marked", container],
    restartArgv: (container) => ({
      stop: ["stop", "--time", "0", container],
      start: ["start", container],
    }),
    removeArgv: (container) => ["rm", "--force", "--volumes", "--time", "0", container],
    nameConflict: () => false,
    removed: (result) => result.code === 0,
    missing: () => false,
    existsArgv: (container) => ["container", "exists", container],
    absent: () => false,
    failure: (step) => new Error(`marked ${step}`),
    unitProblem: () => problem,
    probing: () => {
      seen.order.push("started");
      return (passed): void => {
        seen.outcomes.push(passed);
        seen.order.push("ended");
      };
    },
  };
  return { dialect, seen };
}

async function probed(
  settings: Settings,
  problem?: string,
): Promise<{ readonly detail: string; readonly seen: Recorded; readonly starts: string[][] }> {
  const { dialect, seen } = marked(problem);
  const state = await harness({ ...settings, internals: { dialect } });
  try {
    const { detail } = await state.backend.probe();
    const starts = (await fakeCalls(state.argvLog)).filter((argv) => argv[0] === "start");
    return { detail, seen, starts };
  } finally {
    await cleanup(state.root);
  }
}

// Kills: a probe that starts its unit with Podman's argv whatever dialect created it, that never
// asks the dialect to prepare or to judge the unit, that does not tell it how the probe ended,
// or that tells it the probe started only once the probe has done its work.
test("the probe starts, prepares and judges its unit through the dialect", async () => {
  const order = ["started", "prepared", "ended"];
  const passed = await probed({});
  expect(passed.detail).toBe(AVAILABLE);
  expect(passed.starts).toEqual([["start", "--marked", unit]]);
  expect(passed.seen).toEqual({ purposes: ["probe"], outcomes: [true], order });
  const judged = await probed({}, "marked unit problem");
  expect(judged.detail).toBe("marked unit problem");
  expect(judged.seen).toEqual({ purposes: ["probe"], outcomes: [false], order });
});

// Kills: a probe that words the failure of its unit's volumes, create or start itself instead
// of through the dialect that ran them.
test.each([
  ["volume create", {}, `${unit}-tmp`, "marked probe-create-volumes"],
  ["create", { createConflict: true }, "", "marked probe-create"],
  ["start", { startFailure: true }, "", "marked probe-start"],
] as const)(
  "a failed probe unit %s is worded by the dialect",
  async (_step, settings, volume, detail) => {
    const { dialect, seen } = marked();
    const state = await harness({ ...settings, internals: { dialect } });
    try {
      await writeFile(join(state.root, "volume-create-fail"), volume);
      expect(await state.backend.probe()).toEqual({ available: false, detail });
      expect(seen.outcomes).toEqual([false]);
    } finally {
      await cleanup(state.root);
    }
  },
);

// Kills: a lease create that skips the dialect's preparation, which is what puts the profiles
// in place and holds back a runtime the probe has not proven.
test("a lease create prepares through the dialect before it runs podman", async () => {
  const { dialect, seen } = marked();
  dialect.prepare = (purpose): Promise<void> => {
    seen.purposes.push(purpose);
    return Promise.reject(new Error("marked not ready"));
  };
  const state = await harness({ internals: { dialect } });
  try {
    const created = state.backend.createUnit({ leaseId: "held", kind: "check", limits, image });
    expect(await created.then(() => "created", String)).toContain("marked not ready");
    expect(seen.purposes).toEqual(["unit"]);
    expect((await fakeCalls(state.argvLog)).map(verb)).not.toContain("create");
  } finally {
    await cleanup(state.root);
  }
});
