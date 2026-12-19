import { Database } from "bun:sqlite";

import { LeaseStore } from "../src/lease-store.js";

function seedLeasePages(path: string): void {
  using db = new Database(path, { strict: true });
  const pageSize = db.query<{ page_size: number }, []>("PRAGMA page_size").get()?.page_size;
  if (pageSize === undefined) throw new Error("Expected a SQLite page size");
  // Put the leases root (page 2) on disk as an interior page. The next grant
  // fits on the rightmost leaf, so its WAL frame cannot mask damage to the root.
  db.run(
    `INSERT INTO leases (
       id, client, kind, class, pool, slot, memGiB, cpuPct, createdAtS, expiresAtS,
       maxTtlS, lastActivityS, state, workspaceOwned
     ) VALUES
       ('seed-1', 'client', 'check', ?1, 'pool', 'slot', 1, 100, 0, 1, 1, 0, 'released', 1),
       ('seed-2', 'client', 'check', ?1, 'pool', 'slot', 1, 100, 0, 1, 1, 0, 'released', 1)`,
    ["x".repeat(Math.floor((pageSize * 2) / 3))],
  );
  db.run("PRAGMA wal_checkpoint(TRUNCATE)");
}

const path = Bun.argv[2];
if (path === undefined) throw new Error("Expected a lease database path");
const store = new LeaseStore(path, () => 100);
seedLeasePages(path);
const grant = store.acquire(
  {
    id: "crashed-lease",
    client: "client",
    kind: "check",
    class: "check",
    pool: "pool",
    slot: "slot",
    memGiB: 1,
    cpuPct: 100,
    ttlS: 60,
    maxTtlS: 60,
    idleTtlS: null,
    tag: "crash fixture",
    workspaceKey: "workspace",
    limits: { memGiB: 1, cpuPct: 100, pids: 16, timeoutS: 60, outputMaxBytes: 1024 },
  },
  { slots: 1, memGiB: 1, cpuQuotaPct: 100 },
);
if (!grant.granted) throw new Error("Crash fixture did not acquire a lease");
await Bun.write(Bun.stdout, Uint8Array.of(1));
// Keep the handle open while the parent holds the stdin pipe and sends SIGKILL.
await Bun.stdin.text();
store.close();
