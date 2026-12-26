import { expect, test } from "bun:test";

import { podmanCreateArgv, podmanFetchArgv } from "#linux-backend";
import { gitImportArgv } from "#linux-git-import";

import { image, limits } from "./harness.js";

/** The argv of every kind of container the backend makes; the probe unit is a lease unit's. */
function containerArgvs(cgroupParent?: string): Record<string, string[]> {
  return {
    lease: podmanCreateArgv({
      container: "cell-fixture",
      image,
      limits,
      workspace: "/state/workspace",
      cgroupParent,
    }),
    fetch: podmanFetchArgv({
      leaseId: "fixture",
      image,
      limits,
      staging: "/state/stage",
      control: "/run/ctl",
      cgroupParent,
    }),
    import: gitImportArgv({
      name: "cell-git-import-x",
      image,
      bundle: { format: "sha1", head: "a".repeat(40), pack: new Uint8Array(10) },
      resources: { memGiB: 2, cpuPct: 100, pids: 64 },
      cgroupParent,
    }),
  };
}

/** What Podman reads as options: everything before the image. */
function options(argv: readonly string[]): readonly string[] {
  return argv.slice(0, argv.indexOf("--"));
}

// Kills: a container that keeps the host's default log driver, which stores its output in the
// journal or in a file beside the copy the backend reads, or one that names a second driver.
test("every container the backend makes keeps no log of its output", () => {
  for (const [kind, argv] of Object.entries(containerArgvs())) {
    const logging = options(argv).filter((value) => value.startsWith("--log"));
    expect({ kind, logging }).toEqual({ kind, logging: ["--log-driver=none"] });
  }
});

// Kills: a kind of container that is created outside the configured slice, or one that names a
// cgroup parent when none is configured.
test("every container the backend makes runs under the configured slice", () => {
  for (const [parent, expected] of [
    ["fixture.slice", ["fixture.slice"]],
    [undefined, []],
  ] as const) {
    for (const [kind, argv] of Object.entries(containerArgvs(parent))) {
      const parents = options(argv).filter((_, index) => argv[index - 1] === "--cgroup-parent");
      expect({ kind, parents }).toEqual({ kind, parents: [...expected] });
    }
  }
});
