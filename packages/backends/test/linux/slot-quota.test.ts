import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  defaultStorageProber,
  parseLsattrProjectLine,
  parseSlotProjectQuota,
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

// Kills: a missing slot directory accepted by the default prober.
test("the default prober reports no limits for a missing slot directory", async () => {
  const root = await mkdtemp(join(tmpdir(), "cell-slot-quota-"));
  try {
    expect(await defaultStorageProber.slotQuota(join(root, "missing"), 101)).toBeUndefined();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

// Kills: a non-positive or fractional project id reaching the quota tool.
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
