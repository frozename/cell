import { TarArchiveReader } from "@cell/executor";
import { expect, test } from "bun:test";

import { archive, extended, header, MIB, outcomeOf, paxRecord } from "./tar-fixture.js";

const maxPaxMiB = 64;
const maxGlobalHeaders = 1000;

const comment = paxRecord("comment", "c".repeat(MIB - "1048576 comment=\n".length));

/** `count` full extended headers, each before its own entry or all of them global. */
async function* fullHeaders(type: "x" | "g", count: number): AsyncGenerator<Uint8Array> {
  const member = extended(type, comment);
  for (let index = 0; index < count; index += 1) {
    yield await Promise.resolve(member);
    if (type === "x") yield header(String(index));
  }
  yield archive();
}

// Kills: bounding the metadata of each header only, of one header type only, or refusing the
// exact total.
test.each(["x", "g"] as const)("bounds the total PAX metadata of %s headers", async (type) => {
  expect(comment).toHaveLength(MIB);
  expect(await outcomeOf(new TarArchiveReader(fullHeaders(type, maxPaxMiB)))).toBe("accepted");
  expect(await outcomeOf(new TarArchiveReader(fullHeaders(type, maxPaxMiB + 1)))).toBe("quota");
});

// Kills: leaving headers that carry no metadata, and so count towards no other limit, unbounded.
test("bounds the number of global PAX headers", async () => {
  const globals = (count: number): Uint8Array =>
    archive(...Array.from({ length: count }, () => header("pax", "g")), header("entry"));
  const read = (bytes: Uint8Array): Promise<string> =>
    outcomeOf(TarArchiveReader.takingOwnershipOf(bytes));
  expect(await read(globals(maxGlobalHeaders))).toBe("accepted");
  expect(await read(globals(maxGlobalHeaders + 1))).toBe("quota");
});
