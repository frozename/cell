import { expect, test } from "bun:test";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { defaultStorageProber, mountHasProjectQuota } from "#linux-backend";
import { readMountTable } from "#linux-storage-limit";

const entry = (point: string, mountOptions: string, superOptions: string): string =>
  `36 25 98:0 / ${point} ${mountOptions} shared:1 - ext4 /dev/sda1 ${superOptions}`;

// Kills: an enforced project quota on the covering mount is not detected.
test("detects enforced project quota from super and mount options", () => {
  const mountinfo = `${entry("/state", "rw,relatime", "rw,prjquota")}\n`;
  expect(mountHasProjectQuota(mountinfo, "/state/workspaces")).toBe(true);
  expect(mountHasProjectQuota(`${entry("/state", "rw,relatime", "rw,pquota")}\n`, "/state")).toBe(
    true,
  );
  expect(mountHasProjectQuota(`${entry("/state", "rw,prjquota", "rw")}\n`, "/state")).toBe(true);
  expect(
    mountHasProjectQuota(`${entry("/state", "rw,relatime", "rw,prjquota=1")}\n`, "/state"),
  ).toBe(true);
});

// Kills: accounting-only or unrelated quota options are reported as enforced.
test("rejects quota options that do not enforce project quota", () => {
  expect(
    mountHasProjectQuota(`${entry("/state", "rw,relatime", "rw,pqnoenforce")}\n`, "/state"),
  ).toBe(false);
  expect(
    mountHasProjectQuota(
      `${entry("/state", "rw,relatime", "rw,prjquota,pqnoenforce")}\n`,
      "/state",
    ),
  ).toBe(false);
  expect(mountHasProjectQuota(`${entry("/state", "rw,relatime", "rw,uquota")}\n`, "/state")).toBe(
    false,
  );
  expect(mountHasProjectQuota(`${entry("/state", "rw,relatime", "rw,relatime")}\n`, "/state")).toBe(
    false,
  );
});

// Kills: the covering mount is chosen by a non-component prefix, so /a/bc matches the /a/b mount.
test("matches the longest mount point on whole path components", () => {
  const mountinfo = [
    entry("/", "rw,relatime", "rw"),
    entry("/a/b", "rw,relatime", "rw,prjquota"),
  ].join("\n");
  expect(mountHasProjectQuota(`${mountinfo}\n`, "/a/b/c")).toBe(true);
  expect(mountHasProjectQuota(`${mountinfo}\n`, "/a/bc")).toBe(false);
  expect(mountHasProjectQuota(`${mountinfo}\n`, "/elsewhere")).toBe(false);
});

// Kills: an escaped mount point never matches its real path.
test("unescapes octal escapes in mount points", () => {
  const mountinfo = `${entry("/state\\040dir", "rw,relatime", "rw,prjquota")}\n`;
  expect(mountHasProjectQuota(mountinfo, "/state dir/workspaces")).toBe(true);
  expect(mountHasProjectQuota(mountinfo, "/state-other")).toBe(false);
});

// Kills: mountinfo input larger than the hard cap is trusted as detected.
test("rejects mountinfo input over the one MiB cap", () => {
  const mountinfo = `${entry("/", "rw,relatime", "rw,prjquota")}\n${"#".repeat(1_048_576)}`;
  expect(mountHasProjectQuota(mountinfo, "/state")).toBe(false);
});

// Kills: an earlier mount hidden by a later one at the same point decides the quota status.
test("the later of two mounts at one point decides the quota status", () => {
  const quota = entry("/state", "rw,relatime", "rw,prjquota");
  const plain = entry("/state", "rw,relatime", "rw");
  const root = entry("/", "rw,relatime", "rw");
  expect(mountHasProjectQuota(`${quota}\n${plain}\n${root}\n`, "/state/workspaces")).toBe(false);
  expect(mountHasProjectQuota(`${plain}\n${quota}\n${root}\n`, "/state/workspaces")).toBe(true);
});

/** A table served at most `piece` bytes a read, the way the kernel serves its mount table. */
function pieces(table: string, piece: number): Parameters<typeof readMountTable>[0] {
  const bytes = Buffer.from(table);
  let position = 0;
  return (buffer, offset, length) => {
    const served = bytes.subarray(position, position + Math.min(piece, length));
    buffer.set(served, offset);
    position += served.length;
    return Promise.resolve({ bytesRead: served.length });
  };
}

// Kills: a short read taken for the end of the mount table, which loses every later mount.
test("a mount table served in short pieces is read to its end", async () => {
  const lines = [
    entry("/", "rw,relatime", "rw,prjquota"),
    ...Array.from({ length: 200 }, (_, i) => entry(`/mnt/${String(i)}`, "rw,relatime", "rw")),
    entry("/state", "rw,relatime", "rw"),
  ];
  const table = `${lines.join("\n")}\n`;
  const read = await readMountTable(pieces(table, 4096));
  expect(read).toBe(table);
  expect(mountHasProjectQuota(read ?? "", "/state/workspaces")).toBe(false);
});

// Kills: a table cut at the cap returned as complete, or one that exactly fills the cap refused.
test("a mount table past the cap is unproven and one that fills it is read", async () => {
  const cap = 1_048_576;
  expect(await readMountTable(pieces("#".repeat(cap), 65_536))).toHaveLength(cap);
  expect(await readMountTable(pieces("#".repeat(cap + 1), 65_536))).toBeUndefined();
});

// Kills: the device of a missing path is reported from a stale or wrong ancestor.
test("device of a missing child resolves to the existing ancestor's device", async () => {
  const root = await mkdtemp(join(tmpdir(), "cell-storage-limit-"));
  try {
    const expected = (await stat(root, { bigint: true })).dev;
    expect(await defaultStorageProber.device(join(root, "missing", "deeper"))).toBe(expected);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
