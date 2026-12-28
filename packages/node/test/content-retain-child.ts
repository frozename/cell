import { Database } from "bun:sqlite";
import { writeSync } from "node:fs";
import { join } from "node:path";

import { leaseContentStore } from "../src/content-lease.js";
import { ClientContentStore } from "../src/content-store.js";

// Opens a seeded root in another process, retains all its blobs and then retains them again. It
// reports between two batches of the second set and stays there until killed: either while the new
// set is still being held ("hold") or while the earlier one is being released ("release").
const [root, phase] = Bun.argv.slice(2);
if (root === undefined || (phase !== "hold" && phase !== "release"))
  throw new Error("Expected a store root and a phase");
const store = await ClientContentStore.open({ root });
const lease = leaseContentStore(store, "client-a", "check", "lease");
const db = new Database(join(root, "content.sqlite"), { readonly: true });
const blobs = db
  .query<{ sha256: string; size: number }, []>("SELECT sha256, size FROM content_blobs")
  .all();
await lease.retain(blobs);
const counts = db.query<{ held: number }, []>(
  "SELECT COUNT(*) AS held FROM content_refs GROUP BY holder ORDER BY MIN(rowid)",
);
const check = (): void => {
  const [earlier = 0, next = 0] = counts.values().map(([held]) => Number(held));
  const between =
    phase === "hold"
      ? next > 0 && next < blobs.length
      : next === blobs.length && earlier < blobs.length;
  if (between) {
    writeSync(1, "between\n");
    // The process stops here, in the middle of the step, until it is killed.
    Bun.sleepSync(600_000);
  }
  setImmediate(check);
};
setImmediate(check);
await lease.retain(blobs);
throw new Error(`the ${phase} phase was never seen`);
