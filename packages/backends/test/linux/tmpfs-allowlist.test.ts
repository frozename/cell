import type { Resources } from "@cell/contract";

import { expect, test } from "bun:test";

import {
  podmanCreateArgv,
  podmanFetchArgv,
  sandboxTmpfsVolumes,
  tmpfsVolumeCreateArgv,
} from "#linux-backend";

import { image, limits } from "./harness.js";

/**
 * The --mount type=volume keys Podman 4.9.3 accepts (pkg/specgenutil/volumes.go
 * parseMountOptions) that the sandbox may use. Any other key fails create with "invalid mount
 * option"; tmpfs-* keys are refused for volume mounts outright.
 */
const MOUNT_KEYS = new Set([
  "type",
  "source",
  "destination",
  "rw",
  "noexec",
  "nosuid",
  "nodev",
  "U",
]);

/**
 * The bind options Podman's ProcessOptions allowlist (pkg/util/mountOpts.go) accepts for the
 * named volume once parseMountOptions has normalised it (U=true becomes U).
 */
const PROCESS_OPTIONS = new Set(["rw", "noexec", "nosuid", "nodev", "U"]);

/** The `podman volume create --opt` keys the local driver accepts (libpod/runtime_volume_common.go). */
const LOCAL_DRIVER_KEYS = new Set(["type", "device", "o"]);

/**
 * The o= options the local driver hands to mount(8) for the tmpfs, all of which tmpfs or mount(8)
 * understand. inodes= is left out on purpose: Podman reads it as a project quota and refuses it
 * on a tmpfs volume, so the inode cap goes through as the kernel's nr_inodes=.
 */
const TMPFS_MOUNT_KEYS = new Set([
  "uid",
  "gid",
  "mode",
  "noexec",
  "nosuid",
  "nodev",
  "size",
  "nr_inodes",
]);

function key(option: string): string {
  return option.split("=", 1)[0] ?? option;
}

/** The --mount values of one argv. */
function mountValues(argv: readonly string[]): string[] {
  return argv.flatMap((arg, index) => {
    const value = argv[index + 1];
    return arg === "--mount" && value !== undefined ? [value] : [];
  });
}

function expectMountAccepted(mount: string): void {
  // Podman reads a --mount value as one CSV record; a quote would change how it splits.
  expect(mount).not.toContain('"');
  const fields = mount.split(",");
  expect(fields[0]).toBe("type=volume");
  for (const field of fields) expect(MOUNT_KEYS.has(key(field))).toBe(true);
  const options = fields
    .filter((field) => !/^(?:type|source|destination)=/.test(field))
    .map((field) => (field === "U=true" ? "U" : field));
  for (const option of options) expect(PROCESS_OPTIONS.has(key(option))).toBe(true);
}

/** The volume create argv's driver options, each on the local driver's allowlist. */
function driverOptions(argv: readonly string[]): Map<string, string> {
  expect(argv.slice(0, 4)).toEqual(["volume", "create", "--driver", "local"]);
  const options = new Map<string, string>();
  for (const [index, arg] of argv.entries()) {
    if (arg !== "--opt") continue;
    const [optionKey = "", ...value] = (argv[index + 1] ?? "").split("=");
    expect(LOCAL_DRIVER_KEYS.has(optionKey)).toBe(true);
    options.set(optionKey, value.join("="));
  }
  return options;
}

/** The o= options handed to mount(8), each on the tmpfs allowlist and never a zero limit. */
function tmpfsOptionKeys(argv: readonly string[]): Set<string> {
  const driver = driverOptions(argv);
  expect(driver.get("type")).toBe("tmpfs");
  expect(driver.get("device")).toBe("tmpfs");
  const keys = new Set<string>();
  for (const option of (driver.get("o") ?? "").split(",")) {
    const [optionKey = "", value] = option.split("=");
    expect(TMPFS_MOUNT_KEYS.has(optionKey)).toBe(true);
    if (optionKey === "size" || optionKey === "nr_inodes") expect(Number(value)).toBeGreaterThan(0);
    keys.add(optionKey);
  }
  return keys;
}

const cases: readonly [string, Resources][] = [
  ["no disk budget", limits],
  ["a disk budget", { ...limits, diskGiB: 0.001 }],
  ["an inode budget", { ...limits, inodes: 4097 }],
  ["both budgets", { ...limits, diskGiB: 2, inodes: 2 }],
];

// Kills: pinning argv that real Podman 4.9.3 rejects, such as tmpfs-nr_inodes on --mount
// type=tmpfs or nr_inodes, uid, or gid on --tmpfs, none of which its option allowlists carry, or
// dropping a budget from the options that reach the kernel.
test.each(cases)(
  "every sandbox tmpfs option with %s is on Podman's allowlists",
  (_name, unitLimits) => {
    const lease = podmanCreateArgv({
      container: "cell-fixture",
      image,
      workspace: "/state/workspace",
      limits: unitLimits,
    });
    const fetch = podmanFetchArgv({
      leaseId: "fixture",
      image,
      limits: unitLimits,
      staging: "/state/stage",
      control: "/run/ctl",
    });
    for (const argv of [lease, fetch]) {
      expect(argv).not.toContain("--tmpfs");
      const mounts = mountValues(argv);
      expect(mounts).toHaveLength(2);
      for (const mount of mounts) expectMountAccepted(mount);
    }
    for (const volume of sandboxTmpfsVolumes("cell-fixture", unitLimits)) {
      const keys = tmpfsOptionKeys(tmpfsVolumeCreateArgv(volume));
      expect(keys.has("nr_inodes")).toBe(unitLimits.inodes !== undefined);
      expect(keys.has("size")).toBe(unitLimits.diskGiB !== undefined);
      expect(lease).toContain(
        `type=volume,source=${volume.name},destination=${volume.destination},rw,noexec,nosuid,nodev,U=true`,
      );
    }
  },
);
