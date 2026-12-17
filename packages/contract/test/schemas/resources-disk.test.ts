import * as contract from "@cell/contract";
import { expect, test } from "bun:test";

const limits = { memGiB: 0.5, cpuPct: 200, pids: 64, timeoutS: 60, outputMaxBytes: 256 };

// Kills: accepting a diskGiB whose byte count diskGiBToBytes would throw on, below the half-byte
// floor or at or above the largest exactly representable byte count, or rejecting an omitted one.
test("ResourcesSchema accepts optional disk and inode limits only in the documented shape", () => {
  expect(contract.ResourcesSchema.safeParse(limits)).toEqual({ success: true, data: limits });
  for (const diskGiB of [
    0,
    -1,
    -0.5,
    Infinity,
    NaN,
    "1",
    null,
    true,
    1e-10,
    0.5 / 1024 ** 3 / 2,
    8388608,
    1e15,
  ]) {
    expect(contract.ResourcesSchema.safeParse({ ...limits, diskGiB }).success).toBe(false);
  }
  for (const inodes of [0, -1, 1.5, Infinity, NaN, "10", null, true]) {
    expect(contract.ResourcesSchema.safeParse({ ...limits, inodes }).success).toBe(false);
  }
  expect(contract.ResourcesSchema.safeParse({ ...limits, diskGiB: 0.001 }).success).toBe(true);
  expect(contract.ResourcesSchema.safeParse({ ...limits, diskGiB: 2 }).success).toBe(true);
  // The accepted region's edges: half a byte rounds up to one byte; 8388607 GiB is the largest
  // whole GiB whose byte count stays exactly representable.
  expect(contract.ResourcesSchema.safeParse({ ...limits, diskGiB: 0.5 / 1024 ** 3 }).success).toBe(
    true,
  );
  expect(contract.ResourcesSchema.safeParse({ ...limits, diskGiB: 8388607 }).success).toBe(true);
  expect(contract.ResourcesSchema.safeParse({ ...limits, inodes: 1 }).success).toBe(true);
  const both = { ...limits, diskGiB: 0.001, inodes: 10 };
  expect(contract.ResourcesSchema.safeParse(both)).toEqual({ success: true, data: both });
});
