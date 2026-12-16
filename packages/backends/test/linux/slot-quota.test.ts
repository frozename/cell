import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { defaultStorageProber, parseSlotProjectQuota } from "#linux-backend";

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
