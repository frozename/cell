import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";

import {
  createSlotQuotaReader,
  defaultStorageProber,
  parseLsattrProjectLine,
  type SlotProjectAttrs,
  type SlotProjectQuota,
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

/** One shared filesystem device for every path; the reader compares the slot against its reference. */
function sameDevice(): (path: string) => Promise<bigint> {
  return (): Promise<bigint> => Promise.resolve(1n);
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
      dev: sameDevice(),
    });
    // The project's 1 GiB block limit reaches statfs as f_blocks * f_bsize and its inode limit
    // as f_files; the filesystem's own size differs, so the limits are the project's.
    expect(await reader(join(root, "pool", "slot-0"), 101)).toEqual({
      hardBytes: 262_144 * 4096,
      hardInodes: 4096,
      blockBytes: 4096,
      xfs: false,
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

// Kills: a wrong statfs magic reported as the XFS magic or vice versa. The reader's XFS flag
// pins the magic value a test can see: XFS_SUPER_MAGIC (0x58465342) reads true, every other
// filesystem — ext4's 0xef53 among them — reads false.
test("the slot quota reader reports the XFS statfs magic and only the XFS statfs magic", async () => {
  const root = await mkdtemp(join(tmpdir(), "cell-slot-quota-"));
  try {
    await mkdir(join(root, "pool", "slot-0"), { recursive: true });
    const readerWith = (
      type: number,
    ): ((directory: string, project: number) => Promise<SlotProjectQuota | undefined>) =>
      createSlotQuotaReader({
        statfs: (path): Promise<StatfsFixture> =>
          Promise.resolve(
            basename(path) === "slot-0"
              ? statfsFixture({ type, blocks: 262_144, files: 4096 })
              : statfsFixture({ type, blocks: 25_000_000, files: 500_000 }),
          ),
        readAttrs: attrsBySlot(),
        dev: sameDevice(),
      });
    expect(await readerWith(0x58465342)(join(root, "pool", "slot-0"), 101)).toEqual({
      hardBytes: 262_144 * 4096,
      hardInodes: 4096,
      blockBytes: 4096,
      xfs: true,
    });
    expect(await readerWith(0xef53)(join(root, "pool", "slot-0"), 101)).toEqual({
      hardBytes: 262_144 * 4096,
      hardInodes: 4096,
      blockBytes: 4096,
      xfs: false,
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
      dev: sameDevice(),
    });
    expect(await reader(join(root, "pool", "slot-0"), 101)).toEqual({
      hardBytes: 262_144 * 4096,
      hardInodes: 4096,
      blockBytes: 4096,
      xfs: false,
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
        dev: sameDevice(),
      });
      expect(await reader(join(root, "pool", "slot-0"), 101)).toBeUndefined();
    }
    const unreadable = createSlotQuotaReader({
      statfs,
      readAttrs: (): Promise<SlotProjectAttrs | undefined> => Promise.resolve(undefined),
      dev: sameDevice(),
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
      dev: sameDevice(),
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
      dev: sameDevice(),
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
      dev: sameDevice(),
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
      dev: sameDevice(),
    });
    expect(await reader(join(root, "pool", "slot-0"), 101)).toBeUndefined();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

// Kills: a project limited on one axis only reported as limited on both. The byte axis of an
// inode-only project reports the filesystem's free size, and the free size is not a limit the
// probe may call verified.
test("the slot quota reader detects a missing limit per axis", async () => {
  const root = await mkdtemp(join(tmpdir(), "cell-slot-quota-"));
  try {
    await mkdir(join(root, "pool", "slot-0"), { recursive: true });
    // The inode-only project: its byte axis reports the filesystem's free blocks, which match
    // the reference, and its inode axis is the project's real limit.
    const inodeOnly = createSlotQuotaReader({
      statfs: (path): Promise<StatfsFixture> =>
        Promise.resolve(
          basename(path) === "slot-0"
            ? statfsFixture({ blocks: 24_999_000, files: 4096 })
            : statfsFixture({ blocks: 24_999_000, files: 500_000 }),
        ),
      readAttrs: attrsBySlot(),
      dev: sameDevice(),
    });
    expect(await inodeOnly(join(root, "pool", "slot-0"), 101)).toEqual({
      hardBytes: undefined,
      hardInodes: 4096,
      blockBytes: 4096,
      xfs: false,
    });
    // The byte-only project: its inode axis reports the filesystem's own count, which matches
    // the reference, and its byte axis is the project's real limit.
    const bytesOnly = createSlotQuotaReader({
      statfs: (path): Promise<StatfsFixture> =>
        Promise.resolve(
          basename(path) === "slot-0"
            ? statfsFixture({ blocks: 262_144, files: 500_000 })
            : statfsFixture({ blocks: 25_000_000, files: 500_000 }),
        ),
      readAttrs: attrsBySlot(),
      dev: sameDevice(),
    });
    expect(await bytesOnly(join(root, "pool", "slot-0"), 101)).toEqual({
      hardBytes: 262_144 * 4096,
      hardInodes: undefined,
      blockBytes: 4096,
      xfs: false,
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

// Kills: a reader that reads the reference outside the two slot reads. An XFS inode count that
// grows while the reference walk runs hides from back-to-back slot reads, and a reference read
// later then compares two stale-equal counts as a fixed limit. The reference read must sit
// between the slot reads, so the count that grew during the walk shows up as drift.
test("the slot quota reader reads the reference between the two slot reads", async () => {
  const root = await mkdtemp(join(tmpdir(), "cell-slot-quota-"));
  try {
    await mkdir(join(root, "pool", "slot-0"), { recursive: true });
    let slotReads = 0;
    let grown = false;
    const order: string[] = [];
    const reader = createSlotQuotaReader({
      statfs: (path): Promise<StatfsFixture> => {
        order.push(basename(path));
        const slot = basename(path) === "slot-0";
        if (slot) slotReads++;
        // The filesystem's inode count grows once the reference walk has run, standing in for
        // XFS computing f_files between the reads.
        if (!slot) grown = true;
        return Promise.resolve(
          slot
            ? statfsFixture({ blocks: 262_144, files: grown ? 500_001 : 500_000 })
            : statfsFixture({ blocks: 25_000_000, files: 500_001 }),
        );
      },
      readAttrs: attrsBySlot(),
      dev: sameDevice(),
    });
    expect(await reader(join(root, "pool", "slot-0"), 101)).toEqual({
      hardBytes: 262_144 * 4096,
      hardInodes: undefined,
      blockBytes: 4096,
      xfs: false,
    });
    expect(order).toEqual(["slot-0", "pool", "slot-0"]);
    expect(slotReads).toBe(2);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

// Kills: a dynamically computed inode count — XFS derives f_files between reads — read as a real
// limit when it merely differs from the reference. A count that changes between two reads of
// the same directory cannot be a fixed project limit, so the axis is missing.
test("the slot quota reader treats a varying inode count as missing", async () => {
  const root = await mkdtemp(join(tmpdir(), "cell-slot-quota-"));
  try {
    await mkdir(join(root, "pool", "slot-0"), { recursive: true });
    let slotReads = 0;
    const reader = createSlotQuotaReader({
      statfs: (path): Promise<StatfsFixture> =>
        Promise.resolve(
          basename(path) === "slot-0"
            ? statfsFixture({
                blocks: 262_144,
                // The slot's own inode count drifts between reads: the filesystem computes it.
                // The drift starts away from the reference count, so the axis reads as missing
                // on the drift alone, never by coinciding with the filesystem's own count.
                files: 480_000 + (slotReads++ % 2),
              })
            : statfsFixture({ blocks: 25_000_000, files: 500_000 }),
        ),
      readAttrs: attrsBySlot(),
      dev: sameDevice(),
    });
    expect(await reader(join(root, "pool", "slot-0"), 101)).toEqual({
      hardBytes: 262_144 * 4096,
      hardInodes: undefined,
      blockBytes: 4096,
      xfs: false,
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

// Kills: a reference ancestor on another filesystem — the pool root tagged at a mount root —
// compared against the slot's limits as if they shared a size. The comparison is meaningless
// across devices, so the slot fails closed.
test("the slot quota reader refuses a reference on another filesystem", async () => {
  const root = await mkdtemp(join(tmpdir(), "cell-slot-quota-"));
  try {
    await mkdir(join(root, "pool", "slot-0"), { recursive: true });
    const reader = createSlotQuotaReader({
      statfs: (path): Promise<StatfsFixture> =>
        Promise.resolve(
          basename(path) === "slot-0"
            ? statfsFixture({ blocks: 262_144, files: 4096 })
            : statfsFixture({ blocks: 25_000_000, files: 500_000 }),
        ),
      readAttrs: attrsBySlot(),
      dev: (path): Promise<bigint> => Promise.resolve(BigInt(basename(path) === "slot-0" ? 1 : 2)),
    });
    expect(await reader(join(root, "pool", "slot-0"), 101)).toBeUndefined();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

// Kills: a reference-device comparison that reads the wrong paths — the slot against an
// inherit-flagged ancestor the walk skips, or against a higher ancestor — decided as another
// filesystem. The comparison is exactly the slot directory's resolved device against the nearest
// untagged ancestor's device, and those two reads alone decide it.
test("the slot quota reader compares only the slot directory's device against the reference's", async () => {
  const root = await mkdtemp(join(tmpdir(), "cell-slot-quota-"));
  try {
    const slot = join(root, "outer", "mid", "slot-0");
    await mkdir(slot, { recursive: true });
    const devCalls: string[] = [];
    // The slot and its grandparent share a device; the middle directory — which the attribute
    // walk skips because it still carries the inherit flag — sits on another one, and the
    // reference is the grandparent the walk stops at.
    const devices = new Map([
      ["slot-0", 1n],
      ["mid", 2n],
      ["outer", 1n],
    ]);
    const reader = createSlotQuotaReader({
      statfs: (path): Promise<StatfsFixture> =>
        Promise.resolve(
          basename(path) === "slot-0"
            ? statfsFixture({ blocks: 262_144, files: 4096 })
            : statfsFixture({ blocks: 25_000_000, files: 500_000 }),
        ),
      readAttrs: (path): Promise<SlotProjectAttrs | undefined> =>
        Promise.resolve({
          projectId: basename(path) === "slot-0" ? 101 : 0,
          projectInherit: basename(path) !== "outer",
        }),
      dev: (path): Promise<bigint> => {
        devCalls.push(path);
        return Promise.resolve(devices.get(basename(path)) ?? 1n);
      },
    });
    expect(await reader(slot, 101)).toEqual({
      hardBytes: 262_144 * 4096,
      hardInodes: 4096,
      blockBytes: 4096,
      xfs: false,
    });
    // The device probe reads exactly the slot's resolved directory and the reference ancestor,
    // and never the skipped middle directory.
    expect(devCalls.map((path) => basename(path))).toEqual(["slot-0", "outer"]);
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
