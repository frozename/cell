import { paxMilliseconds, TarArchiveReader } from "@cell/executor";
import { expect, test } from "bun:test";

import { archive, extended, header, outcomeOf, paxRecord } from "./tar-fixture.js";

const read = (bytes: Uint8Array): Promise<string> =>
  outcomeOf(TarArchiveReader.takingOwnershipOf(bytes));

const longest: [string, string][] = [
  ["mtime", `1.${"5".repeat(62)}`],
  ["path", "p/".repeat(2047) + "pp"],
  ["linkpath", "l".repeat(4095)],
  ["size", "0"],
];

// Kills: refusing a value at its limit, or a limit in characters that a real path can pass.
test.each(longest)("accepts the longest %s an entry can have", async (key, value) => {
  const type = key === "linkpath" ? "2" : "0";
  expect(await read(archive(extended("x", paxRecord(key, value)), header("entry", type)))).toBe(
    "accepted",
  );
});

const overlong: [string, string][] = [
  ["mtime", `1.${"5".repeat(63)}`],
  ["path", "p/".repeat(2048) + "p"],
  ["path", "é/".repeat(1366)],
  ["linkpath", "l".repeat(4096)],
  ["size", "1".repeat(17)],
];

// Kills: checking a value only when an entry uses it, so that every later entry checks it again.
// The global record precedes entries that override it, so only a check of the record refuses it.
test.each(overlong)("refuses an overlong %s where its record is read", async (key, value) => {
  const own = { mtime: "1", path: "own", linkpath: "own", size: "0" }[key] ?? "";
  for (const type of ["x", "g"] as const) {
    const member = [extended(type, paxRecord(key, value))];
    if (type === "g") member.push(extended("x", paxRecord(key, own)));
    expect(await read(archive(...member, header("entry", "2")))).toBe("reject");
  }
});

// Kills: a limit that refuses the nanosecond fractions tar writers store.
test("keeps nanosecond fractions", async () => {
  const mtime = "1710000000.123456789";
  const { entries } = await TarArchiveReader.takingOwnershipOf(
    archive(extended("g", paxRecord("mtime", mtime)), header("one"), header("two")),
  ).read();
  expect(entries.map((entry) => entry.mtime)).toEqual([mtime, mtime]);
  expect(paxMilliseconds(mtime)).toBe(1710000000123n);
});

// Kills: bounding only the archive reader, leaving the other callers of the parser unbounded.
test("the timestamp parser refuses an overlong value itself", () => {
  expect(paxMilliseconds(`1.${"5".repeat(62)}`)).toBe(1555n);
  expect(paxMilliseconds(`-${"0".repeat(62)}1`)).toBe(-1000n);
  expect(() => paxMilliseconds(`1.${"0".repeat(63)}`)).toThrow();
});
