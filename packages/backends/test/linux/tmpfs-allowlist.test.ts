import type { Resources } from "@cell/contract";

import { expect, test } from "bun:test";

import { podmanCreateArgv, podmanFetchArgv } from "#linux-backend";

import { image, limits } from "./harness.js";

/**
 * The --mount type=volume keys Podman 4.9.3 accepts (pkg/specgenutil/volumes.go
 * parseMountOptions) that the sandbox may use. Every key outside parseMountOptions fails create
 * with "invalid mount option"; tmpfs-* keys are rejected for volume mounts outright.
 */
const MOUNT_KEYS = new Set([
  "type",
  "destination",
  "volume-opt",
  "rw",
  "noexec",
  "nosuid",
  "nodev",
  "U",
]);

/**
 * The bind-mount option keys Podman's ProcessOptions allowlist (pkg/util/mountOpts.go) accepts
 * for the named volume once parseMountOptions has normalised it: U=true becomes U, and
 * volume-opt entries are relayed to the volume driver.
 */
const PROCESS_OPTIONS = new Set(["volume-opt", "rw", "noexec", "nosuid", "nodev", "U"]);

/** The driver option keys Podman's local volume driver accepts (libpod/runtime_volume_common.go). */
const LOCAL_DRIVER_KEYS = new Set(["type", "device", "o"]);

/**
 * The o= options the local driver hands to mount(8) for the tmpfs. uid= and gid= are left out:
 * the user namespace maps the sandbox uid, so U=true chowns the root instead. inodes= is left out
 * too: Podman parses it as a project quota and refuses it on a tmpfs volume.
 */
const TMPFS_MOUNT_KEYS = new Set(["mode", "noexec", "nosuid", "nodev", "size", "nr_inodes"]);

/** Splits a --mount value the way Podman does: one CSV record, double quotes around commas. */
function csvFields(value: string): string[] {
  const fields: string[] = [];
  let field = "";
  let quoted = false;
  for (const char of value) {
    if (char === '"') quoted = !quoted;
    else if (char === "," && !quoted) {
      fields.push(field);
      field = "";
    } else field += char;
  }
  expect(quoted).toBe(false);
  fields.push(field);
  return fields;
}

function key(option: string): string {
  return option.split("=", 1)[0] ?? option;
}

/** The volume-opt driver options of one --mount value, keyed by driver option. */
function driverOptions(fields: readonly string[]): Map<string, string> {
  return new Map(
    fields
      .filter((field) => field.startsWith("volume-opt="))
      .map((field) => {
        const [driverKey, ...value] = field.slice("volume-opt=".length).split("=");
        return [driverKey ?? "", value.join("=")] as const;
      }),
  );
}

/** The --mount values of one argv. */
function mountValues(argv: readonly string[]): string[] {
  return argv.flatMap((arg, index) => {
    const value = argv[index + 1];
    return arg === "--mount" && value !== undefined ? [value] : [];
  });
}

function expectPodmanAccepts(mount: string): void {
  const fields = csvFields(mount);
  expect(fields[0]).toBe("type=volume");
  for (const field of fields) expect(MOUNT_KEYS.has(key(field))).toBe(true);
  const normalised = fields
    .filter((field) => !field.startsWith("type=") && !field.startsWith("destination="))
    .map((field) => (field === "U=true" ? "U" : field));
  for (const option of normalised) expect(PROCESS_OPTIONS.has(key(option))).toBe(true);
  const driver = driverOptions(fields);
  for (const driverKey of driver.keys()) expect(LOCAL_DRIVER_KEYS.has(driverKey)).toBe(true);
  expect(driver.get("type")).toBe("tmpfs");
  expect(driver.get("device")).toBe("tmpfs");
}

/** The o= options the volume hands to mount(8), each on the tmpfs allowlist and never zero. */
function tmpfsOptions(mount: string): string[] {
  const options = (driverOptions(csvFields(mount)).get("o") ?? "").split(",");
  for (const option of options) {
    const [optionKey = "", value] = option.split("=");
    expect(TMPFS_MOUNT_KEYS.has(optionKey)).toBe(true);
    if (optionKey === "size" || optionKey === "nr_inodes") expect(Number(value)).toBeGreaterThan(0);
  }
  return options;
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
      for (const mount of mounts) {
        expectPodmanAccepts(mount);
        const options = new Set(tmpfsOptions(mount).map(key));
        expect(options.has("nr_inodes")).toBe(unitLimits.inodes !== undefined);
        expect(options.has("size")).toBe(unitLimits.diskGiB !== undefined);
      }
    }
  },
);
