import { expect, test } from "bun:test";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { PROBE_UNIT, PROBE_WORKSPACE } from "./fake-inspection.js";
import { cleanup, harness, image } from "./harness.js";

// The values below were captured from the probe while it still started its unit with an inline
// podman argv and worded its unit failures itself. They pin the probe unit's create and start
// argv and each of those failure messages, so routing them through the runtime dialect, and
// adding engine options that default to unset, changes none of it.

const unit = PROBE_UNIT;

/** The fake podman calls of a log, each as its argv after the storage options. */
function calls(log: string): string[][] {
  const lines = log.split("\n");
  const starts = lines.flatMap((line, index) => (line === "--root" ? [index] : []));
  return starts.map((start, index) => lines.slice(start + 4, starts[index + 1] ?? -1));
}

// Kills: a reordered, reworded, added or dropped argument in the probe unit's create or start
// argv when no engine option is configured.
test("the probe unit create and start argv are byte-identical to the podman-wired probe", async () => {
  const state = await harness({ cgroupParent: "cell.slice" });
  try {
    expect((await state.backend.probe()).available).toBe(true);
    const recorded = calls(await readFile(state.argvLog, "utf8"));
    expect(JSON.stringify(recorded.find((argv) => argv[0] === "create"))).toBe(
      JSON.stringify([
        "create",
        "--name",
        unit,
        "--network=none",
        "--pull=never",
        "--image-volume=ignore",
        "--log-driver=none",
        "--cap-drop=ALL",
        "--security-opt=no-new-privileges",
        "--read-only",
        "--read-only-tmpfs=false",
        "--entrypoint",
        '["sleep","infinity"]',
        "--init",
        "--mount",
        `type=volume,source=${unit}-tmp,destination=/tmp,rw,noexec,nosuid,nodev,U=true`,
        "--mount",
        `type=volume,source=${unit}-home,destination=/home/sandbox,rw,noexec,nosuid,nodev,U=true`,
        "--env",
        "HOME=/home/sandbox",
        "--pids-limit",
        "32",
        "--memory",
        "1g",
        "--cpus",
        "1",
        "--userns=auto",
        "--user=1000:1000",
        "--cgroup-parent",
        "cell.slice",
        "--volume",
        `${join(state.root, "workspaces", PROBE_WORKSPACE)}:/workspace:U,nosuid,nodev`,
        "--volume",
        `${join(state.root, "dependencies")}:/workspace/node_modules:ro,nosuid,nodev`,
        "--workdir",
        "/workspace",
        "--",
        image,
      ]),
    );
    expect(recorded.filter((argv) => argv[0] === "start")).toEqual([["start", unit]]);
  } finally {
    await cleanup(state.root);
  }
});

// Kills: a reworded probe failure for the unit's tmpfs volumes, its create or its start.
test.each([
  [
    "tmpfs volume create",
    {},
    `${unit}-tmp`,
    "Podman create probe tmpfs volumes failed with exit code 125",
  ],
  [
    "unit create",
    { createConflict: true },
    undefined,
    "Podman create probe unit failed with exit code 125: container name is already in use",
  ],
  [
    "unit start",
    { startFailure: true },
    undefined,
    "Podman start probe unit failed with exit code 125",
  ],
] as const)(
  "a failed probe %s keeps its wording",
  async (_step, settings, failedVolume, detail) => {
    const state = await harness(settings);
    try {
      await writeFile(join(state.root, "volume-create-fail"), failedVolume ?? "");
      expect(await state.backend.probe()).toEqual({ available: false, detail });
    } finally {
      await cleanup(state.root);
    }
  },
);
