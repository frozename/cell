import {
  maxArchiveMemoryBytes,
  SyncCapacity,
  SyncLeaseInvalid,
  TarArchiveReader,
} from "@cell/executor";
import { expect, test } from "bun:test";

import {
  archive,
  blockBytes,
  extended,
  header,
  join,
  MIB,
  outcomeOf,
  paxRecord,
} from "./tar-fixture.js";

/** The event loop turns other work gets while `work` runs. */
async function turnsDuring(work: () => Promise<unknown>): Promise<number> {
  let turns = 0;
  let running = true;
  const next = (): void => {
    if (!running) return;
    turns += 1;
    setImmediate(next);
  };
  setImmediate(next);
  await work();
  running = false;
  return turns;
}

const numbered = (count: number, member: (index: number) => Uint8Array): Uint8Array =>
  archive(...Array.from({ length: count }, (_, index) => member(index)));

const xattrs = Array.from({ length: 4096 }, (_, index) =>
  paxRecord(`SCHILY.xattr.${String(index)}`, ""),
);

const bodies: [string, () => Uint8Array][] = [
  ["entries", (): Uint8Array => numbered(4096, (index) => header(String(index)))],
  [
    "entries with extended headers",
    (): Uint8Array =>
      numbered(2048, (index) =>
        join(extended("x", paxRecord("mtime", "1.5")), header(String(index))),
      ),
  ],
  ["records of one extended header", (): Uint8Array => archive(extended("g", ...xattrs))],
  ["trailing zero blocks", (): Uint8Array => new Uint8Array(16 * MIB)],
];

// Kills: parsing any part of a complete body in one synchronous pass: its entries, its extended
// headers, the records of one of them, or the zero blocks after its end.
test.each(bodies)("parsing many %s lets other work run throughout", async (_label, body) => {
  const reader = TarArchiveReader.takingOwnershipOf(body());
  expect(await turnsDuring(() => reader.inspectOwned())).toBeGreaterThanOrEqual(14);
});

// Kills: ending the parse only once all of it is done, or reporting an aborted signal as a malformed
// body.
test.each(bodies)("an ended lease stops the parse of many %s at a yield", async (_label, body) => {
  const controller = new AbortController();
  let reason: unknown;
  const reader = TarArchiveReader.takingOwnershipOf(body());
  const turns = await turnsDuring(async () => {
    setImmediate(() => {
      controller.abort();
    });
    reason = await reader.inspectOwned(controller.signal).catch((error: unknown) => error);
  });
  expect(reason).toBeInstanceOf(SyncLeaseInvalid);
  expect(turns).toBeLessThanOrEqual(3);
});

// Kills: reporting a lease that the caller's check found ended as a malformed body, or parsing on
// after the check has refused.
test("a check that finds the lease ended ends the parse with its own error", async () => {
  const ended = new SyncLeaseInvalid();
  let checks = 0;
  const reader = TarArchiveReader.takingOwnershipOf(new Uint8Array(16 * MIB));
  const parsed = reader.inspectOwned(undefined, () => {
    checks += 1;
    throw ended;
  });
  expect(await parsed.catch((error: unknown) => error)).toBe(ended);
  expect(checks).toBe(1);
});

// Kills: counting no memory for an entry or an extended header, or not for the metadata it holds;
// going on after a refusal, or reporting it as a malformed or too large archive.
test("each header's memory is asked for before it is decoded, and a refusal ends the parse", async () => {
  const record = paxRecord("mtime", "1.5");
  const body = numbered(3, (index) => join(extended("x", record), header(String(index))));
  const held: number[] = [];
  const parse = (limit: number): Promise<unknown> =>
    TarArchiveReader.takingOwnershipOf(body)
      .inspectOwned(undefined, undefined, (bytes) => held.push(bytes) <= limit)
      .catch((error: unknown) => error);
  await parse(6);
  expect(held).toEqual(Array.from({ length: 3 }, () => [1536 + 2 * record.length, 1536]).flat());
  held.length = 0;
  expect(await parse(4)).toBeInstanceOf(SyncCapacity);
  expect(held).toHaveLength(5);
});

// Kills: a stated maximum below what the fullest archive asks for, so that no budget admits it.
test("the most memory one archive counts covers the limits on its entries and metadata", () => {
  const headers = 2 * 100_000 + 1000;
  expect(maxArchiveMemoryBytes).toBe(headers * 1536 + 2 * 64 * MIB);
});

async function* inChunks(body: Uint8Array, size: number): AsyncGenerator<Uint8Array> {
  for (let offset = 0; offset < body.length; offset += size)
    yield await Promise.resolve(body.subarray(offset, offset + size));
}

const end = 2 * blockBytes;
const slice = 64 * 1024;

// Kills: skipping the bytes at the edge of a slice or a chunk, or accepting a partial last block.
test.each([
  ["zeros only", end + 3 * slice, undefined, "accepted"],
  ["a byte after the end blocks", end + 3 * slice, end, "reject"],
  ["a byte at the end of a slice", end + 3 * slice, end + slice - 1, "reject"],
  ["a byte at the start of a slice", end + 3 * slice, end + slice, "reject"],
  ["a last byte", end + 3 * slice, end + 3 * slice - 1, "reject"],
  ["a partial block", end + 3 * slice + 1, undefined, "reject"],
  ["a partial block of a short tail", end + blockBytes - 1, undefined, "reject"],
])("checks a tail with %s", async (_label, length, set, expected) => {
  const body = new Uint8Array(length);
  if (set !== undefined) body[set] = 1;
  expect(await outcomeOf(TarArchiveReader.takingOwnershipOf(body))).toBe(expected);
  for (const size of [777, 100_000])
    expect(await outcomeOf(new TarArchiveReader(inChunks(body, size)))).toBe(expected);
});
