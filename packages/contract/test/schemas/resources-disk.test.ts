import * as contract from "@cell/contract";
import { expect, test } from "bun:test";

const limits = { memGiB: 0.5, cpuPct: 200, pids: 64, timeoutS: 60, outputMaxBytes: 256 };

// Kills: accepting a non-positive, non-finite or non-integer disk/inode limit, or rejecting an omitted one.
test("ResourcesSchema accepts optional disk and inode limits only in the documented shape", () => {
  expect(contract.ResourcesSchema.safeParse(limits)).toEqual({ success: true, data: limits });
  for (const diskGiB of [0, -1, -0.5, Infinity, NaN, "1", null, true]) {
    expect(contract.ResourcesSchema.safeParse({ ...limits, diskGiB }).success).toBe(false);
  }
  for (const inodes of [0, -1, 1.5, Infinity, NaN, "10", null, true]) {
    expect(contract.ResourcesSchema.safeParse({ ...limits, inodes }).success).toBe(false);
  }
  expect(contract.ResourcesSchema.safeParse({ ...limits, diskGiB: 0.001 }).success).toBe(true);
  expect(contract.ResourcesSchema.safeParse({ ...limits, diskGiB: 2 }).success).toBe(true);
  expect(contract.ResourcesSchema.safeParse({ ...limits, inodes: 1 }).success).toBe(true);
  const both = { ...limits, diskGiB: 0.001, inodes: 10 };
  expect(contract.ResourcesSchema.safeParse(both)).toEqual({ success: true, data: both });
});
