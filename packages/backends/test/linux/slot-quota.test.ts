import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";

import {
  createSlotQuotaReader,
  defaultStorageProber,
  parseLsattrProjectLine,
  parseSlotProjectQuota,
  type SlotProjectAttrs,
} from "#linux-backend";

// e2fsprogs prints the project ID in a five-column field, then the 22-character flag string
// ("P" marks project inheritance, "-" an unset flag), then the path. Samples below are the real
// output of `lsattr -p -d` on XFS and ext4 slot directories.

// Kills: the project ID or the inherit flag read from the wrong lsattr field.
test("parses the project id and inherit flag from lsattr -p -d output", () => {
  // XFS directory in project 101 with the inherit flag set; XFS reports no other flags here.
  expect(
    parseLsattrProjectLine("  101 -------------------P-- /var/lib/cell/workspaces/slot-0\n"),
  ).toEqual({ projectId: 101, projectInherit: true });
  // ext4 directory: the extents flag "e" is set, alongside the inherit flag.
  expect(parseLsattrProjectLine("    1 --------------e----P-- /srv/pool/slot-a\n")).toEqual({
    projectId: 1,
    projectInherit: true,
  });
  // The largest 32-bit project ID needs no padding in the five-column field.
  expect(parseLsattrProjectLine("4294967295 -------------------P-- /srv/pool/slot-a\n")).toEqual({
    projectId: 4_294_967_295,
    projectInherit: true,
  });
});

// Kills: a directory without project inheritance, or without a project ID, reported as verified.
test("parses a directory without the inherit flag", () => {
  // Untagged XFS directory: no project ID, no flags.
  expect(parseLsattrProjectLine("    0 ---------------------- /srv/pool/slot-a\n")).toEqual({
    projectId: 0,
    projectInherit: false,
  });
  // Directory in project 101 but created without the inherit flag.
  expect(parseLsattrProjectLine("  101 ---------------------- /srv/pool/slot-a\n")).toEqual({
    projectId: 101,
    projectInherit: false,
  });
  // Untagged ext4 directory: the extents flag is the only flag set.
  expect(parseLsattrProjectLine("    0 --------------e------- /srv/pool/slot-a\n")).toEqual({
    projectId: 0,
    projectInherit: false,
  });
});

// Kills: output without a project field, a truncated line, or an error message parsed as attributes.
test("rejects output that is not an lsattr -p -d line", () => {
  // lsattr without -p leads with the flag string; there is no project field to read.
  expect(parseLsattrProjectLine("--------------e------- /srv/pool/slot-a\n")).toBeUndefined();
  // A line cut off after the project field has no flag string.
  expect(parseLsattrProjectLine("  101\n")).toBeUndefined();
  expect(parseLsattrProjectLine("")).toBeUndefined();
  // lsattr writes its failures to stderr and nothing to stdout; a stray message must not parse.
  expect(
    parseLsattrProjectLine("lsattr: while reading project: Inappropriate ioctl\n"),
  ).toBeUndefined();
});

// Kills: a missing slot directory reported as carrying project attributes by the default prober.
test("the default prober reports no project attributes for a missing directory", async () => {
  const root = await mkdtemp(join(tmpdir(), "cell-slot-quota-"));
  try {
    expect(await defaultStorageProber.slotProjectAttrs(join(root, "missing"), 101)).toBeUndefined();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

// Kills: hard limits or usage read from the wrong report columns.
test("parses block and inode hard limits from a project report", () => {
  expect(parseSlotProjectQuota("101 1048576 0 1073741824 100 0 4096\n", 101)).toEqual({
    hardBytes: 1_073_741_824,
    hardInodes: 4096,
    usedBytes: 1_048_576,
    usedInodes: 100,
  });
});

// Kills: unit-suffixed report columns parsed as plain byte counts.
test("parses unit-suffixed report columns", () => {
  expect(parseSlotProjectQuota("Project 101 1.00M 0 2.00G 50 0 1000\n", 101)).toEqual({
    hardBytes: 2 * 1024 ** 3,
    hardInodes: 1000,
    usedBytes: 1024 ** 2,
    usedInodes: 50,
  });
});

// Kills: an "unlimited" column shifting the columns that follow it.
test("keeps unlimited columns in place", () => {
  expect(parseSlotProjectQuota("101 100 0 unlimited 10 0 4096\n", 101)).toEqual({
    hardBytes: undefined,
    hardInodes: 4096,
    usedBytes: 100,
    usedInodes: 10,
  });
});

// Kills: a report for another project, a truncated report, or a header parsed as the slot's limits.
test("rejects reports for another project or truncated reports", () => {
  expect(parseSlotProjectQuota("102 1 0 5 1 0 5\n", 101)).toBeUndefined();
  expect(parseSlotProjectQuota("101 1 0 5\n", 101)).toBeUndefined();
  expect(parseSlotProjectQuota("Project used soft hard grace\n", 101)).toBeUndefined();
});

/** The statfs result shape node reports for a mounted filesystem; the reader consumes four fields. */
interface StatfsFixture {
  readonly type: number;
  readonly bsize: number;
  readonly frsize: number;
  readonly blocks: number;
  readonly bfree: number;
  readonly bavail: number;
  readonly files: number;
  readonly ffree: number;
  readonly favail: number;
}

function statfsFixture(overrides: Partial<StatfsFixture>): StatfsFixture {
  return {
    type: 0xef53,
    bsize: 4096,
    frsize: 4096,
    blocks: 0,
    bfree: 0,
    bavail: 0,
    files: 0,
    ffree: 0,
    favail: 0,
    ...overrides,
  };
}

/** Project-attribute fakes: the slot directory carries the pool's project, ancestors carry none. */
function attrsBySlot(): (path: string) => Promise<SlotProjectAttrs | undefined> {
  return (path): Promise<SlotProjectAttrs | undefined> =>
    Promise.resolve(
      basename(path) === "slot-0"
        ? { projectId: 101, projectInherit: true }
        : { projectId: 0, projectInherit: false },
    );
}

// Kills: the project's hard limits not read from the slot directory's statfs result.
test("the slot quota reader reports the project's hard limits", async () => {
  const root = await mkdtemp(join(tmpdir(), "cell-slot-quota-"));
  try {
    await mkdir(join(root, "pool", "slot-0"), { recursive: true });
    const reader = createSlotQuotaReader({
      statfs: (path): Promise<StatfsFixture> =>
        Promise.resolve(
          basename(path) === "slot-0"
            ? statfsFixture({ blocks: 262_144, files: 4096, bfree: 1000, ffree: 100 })
            : statfsFixture({ blocks: 25_000_000, files: 500_000 }),
        ),
      readAttrs: attrsBySlot(),
    });
    // The project's 1 GiB block limit reaches statfs as f_blocks * f_bsize and its inode limit
    // as f_files; the filesystem's own size differs, so the limits are the project's.
    expect(await reader(join(root, "pool", "slot-0"), 101)).toEqual({
      hardBytes: 262_144 * 4096,
      hardInodes: 4096,
      usedBytes: undefined,
      usedInodes: undefined,
      blockBytes: 4096,
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

// Kills: the block size read from frsize alone, which XFS leaves zero.
test("the slot quota reader falls back to bsize when frsize is zero", async () => {
  const root = await mkdtemp(join(tmpdir(), "cell-slot-quota-"));
  try {
    await mkdir(join(root, "pool", "slot-0"), { recursive: true });
    const reader = createSlotQuotaReader({
      statfs: (path): Promise<StatfsFixture> =>
        Promise.resolve(
          basename(path) === "slot-0"
            ? statfsFixture({ frsize: 0, blocks: 262_144, files: 4096 })
            : statfsFixture({ frsize: 0, blocks: 25_000_000, files: 500_000 }),
        ),
      readAttrs: attrsBySlot(),
    });
    expect(await reader(join(root, "pool", "slot-0"), 101)).toEqual({
      hardBytes: 262_144 * 4096,
      hardInodes: 4096,
      usedBytes: undefined,
      usedInodes: undefined,
      blockBytes: 4096,
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

// Kills: a slot directory in another project, with no project, or without the inherit flag — or
// with unreadable attributes — reported as carrying the pool's limits.
test("the slot quota reader refuses directories that do not carry the project", async () => {
  const root = await mkdtemp(join(tmpdir(), "cell-slot-quota-"));
  try {
    await mkdir(join(root, "pool", "slot-0"), { recursive: true });
    const statfs = (_path: string): Promise<StatfsFixture> =>
      Promise.resolve(statfsFixture({ blocks: 262_144, files: 4096 }));
    for (const attrs of [
      { projectId: 102, projectInherit: true },
      { projectId: 0, projectInherit: true },
      { projectId: 101, projectInherit: false },
    ] satisfies SlotProjectAttrs[]) {
      const reader = createSlotQuotaReader({
        statfs,
        readAttrs: (): Promise<SlotProjectAttrs | undefined> => Promise.resolve(attrs),
      });
      expect(await reader(join(root, "pool", "slot-0"), 101)).toBeUndefined();
    }
    const unreadable = createSlotQuotaReader({
      statfs,
      readAttrs: (): Promise<SlotProjectAttrs | undefined> => Promise.resolve(undefined),
    });
    expect(await unreadable(join(root, "pool", "slot-0"), 101)).toBeUndefined();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

// Kills: a project without a hard limit — which statfs reports at the filesystem's own size —
// accepted as a real limit.
test("the slot quota reader treats filesystem-sized limits as missing", async () => {
  const root = await mkdtemp(join(tmpdir(), "cell-slot-quota-"));
  try {
    await mkdir(join(root, "pool", "slot-0"), { recursive: true });
    const wholeFilesystem = statfsFixture({ blocks: 25_000_000, files: 500_000 });
    const reader = createSlotQuotaReader({
      // The unlimited project and the non-project ancestor report the filesystem's own size.
      statfs: (): Promise<StatfsFixture> => Promise.resolve(wholeFilesystem),
      readAttrs: attrsBySlot(),
    });
    expect(await reader(join(root, "pool", "slot-0"), 101)).toBeUndefined();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

// Kills: a zero block or file count read as a real limit.
test("the slot quota reader refuses zero limits", async () => {
  const root = await mkdtemp(join(tmpdir(), "cell-slot-quota-"));
  try {
    await mkdir(join(root, "pool", "slot-0"), { recursive: true });
    const reader = createSlotQuotaReader({
      statfs: (path): Promise<StatfsFixture> =>
        Promise.resolve(
          basename(path) === "slot-0"
            ? statfsFixture({ blocks: 0, files: 4096 })
            : statfsFixture({ blocks: 25_000_000, files: 500_000 }),
        ),
      readAttrs: attrsBySlot(),
    });
    expect(await reader(join(root, "pool", "slot-0"), 101)).toBeUndefined();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

// Kills: a failing statfs crashing the reader or reported as limits.
test("the slot quota reader refuses a failing statfs", async () => {
  const root = await mkdtemp(join(tmpdir(), "cell-slot-quota-"));
  try {
    await mkdir(join(root, "pool", "slot-0"), { recursive: true });
    const reader = createSlotQuotaReader({
      statfs: (): Promise<StatfsFixture> => Promise.reject(new Error("statfs failed")),
      readAttrs: attrsBySlot(),
    });
    expect(await reader(join(root, "pool", "slot-0"), 101)).toBeUndefined();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

// Kills: a slot whose every ancestor carries the inherit flag — with no filesystem-sized
// reference to compare against — accepted as limited.
test("the slot quota reader refuses without a non-project ancestor", async () => {
  const root = await mkdtemp(join(tmpdir(), "cell-slot-quota-"));
  try {
    await mkdir(join(root, "pool", "slot-0"), { recursive: true });
    const reader = createSlotQuotaReader({
      statfs: (): Promise<StatfsFixture> =>
        Promise.resolve(statfsFixture({ blocks: 262_144, files: 4096 })),
      readAttrs: (): Promise<SlotProjectAttrs | undefined> =>
        Promise.resolve({ projectId: 101, projectInherit: true }),
    });
    expect(await reader(join(root, "pool", "slot-0"), 101)).toBeUndefined();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

// Kills: a missing slot directory accepted by the default prober.
test("the default prober reports no limits for a missing slot directory", async () => {
  const root = await mkdtemp(join(tmpdir(), "cell-slot-quota-"));
  try {
    expect(await defaultStorageProber.slotQuota(join(root, "missing"), 101)).toBeUndefined();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

// Kills: a non-positive or fractional project id reaching the statfs reader.
test("the default prober reports no limits for an invalid project id", async () => {
  const root = await mkdtemp(join(tmpdir(), "cell-slot-quota-"));
  try {
    expect(await defaultStorageProber.slotQuota(root, 0)).toBeUndefined();
    expect(await defaultStorageProber.slotQuota(root, -1)).toBeUndefined();
    expect(await defaultStorageProber.slotQuota(root, 1.5)).toBeUndefined();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
