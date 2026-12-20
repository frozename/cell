import { SQLiteError } from "bun:sqlite";

import { LeaseStore } from "../src/lease-store.js";
import { clock, grant, limits } from "./fixtures.js";

const SQLITE_BUSY = 5;
const BEGIN_ATTEMPTS = 5;

const [, , path, id, dimension] = Bun.argv;
if (path === undefined || id === undefined) {
  throw new Error("Missing contender arguments");
}
let clockReads = 0;
const store = new LeaseStore(path, () => {
  clockReads += 1;
  return clock();
});
const caps = {
  ...limits,
  ...(dimension === "slots" && { slots: 1 }),
  ...(dimension === "memory" && { memGiB: grant.memGiB }),
  ...(dimension === "cpu" && { cpuQuotaPct: grant.cpuPct }),
};

function isBusy(error: unknown): boolean {
  return error instanceof SQLiteError && (error.errno & 0xff) === SQLITE_BUSY;
}

// The store reads its clock only inside the write body, after BEGIN IMMEDIATE took the lock. An
// unchanged read count therefore proves a busy failure came from a refused BEGIN: nothing was read
// or written, so repeating the whole acquire is the same as retrying the BEGIN. A busy failure
// anywhere else, or any other error, propagates and fails the contender. "busy" reports a BEGIN
// that stayed busy through every attempt, which is a lock timeout, not an admission result.
async function contend(id: string): Promise<"true" | "false" | "busy"> {
  for (let attempt = 1; ; attempt += 1) {
    const readsBefore = clockReads;
    try {
      return store.acquire({ ...grant, id, slot: id }, caps).granted ? "true" : "false";
    } catch (error) {
      if (!isBusy(error) || clockReads !== readsBefore) throw error;
      if (attempt >= BEGIN_ATTEMPTS) return "busy";
      await Bun.sleep(attempt * 10);
    }
  }
}

await Bun.stdout.write("ready\n");
for await (const _ of Bun.stdin.stream()) {
  break;
}
try {
  await Bun.stdout.write(`${await contend(id)}\n`);
} finally {
  store.close();
}
