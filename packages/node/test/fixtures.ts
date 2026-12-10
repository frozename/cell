import type { Database } from "bun:sqlite";

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { AcquireLeaseInput, PoolLimits } from "../src/lease-store.js";

export const grant: Readonly<AcquireLeaseInput> = Object.freeze({
  id: "a",
  client: "c",
  kind: "check",
  class: "class-a",
  pool: "p",
  slot: "s",
  memGiB: 3,
  cpuPct: 100,
  ttlS: 10,
  maxTtlS: 20,
  idleTtlS: null,
});

export const limits: Readonly<PoolLimits> = Object.freeze({
  slots: 5,
  memGiB: 30,
  cpuQuotaPct: 500,
});
export const clock = (): number => 100;

/** Tests that synthesize an older schema from a freshly populated database need its actual shape. */
export function stripFixtureV5(db: Database): void {
  db.run(`
    DROP TRIGGER require_workspace_owner;
    DROP INDEX workspace_gc_order;
    DROP TABLE workspace_gc;
    ALTER TABLE leases DROP COLUMN endedAtS;
    ALTER TABLE leases DROP COLUMN workspaceOwned;
  `);
}

export function temporaryDatabase(): { path: string; [Symbol.dispose]: () => void } {
  const directory = mkdtempSync(join(tmpdir(), "cell-node-"));
  return {
    path: join(directory, "leases.sqlite"),
    [Symbol.dispose](): void {
      rmSync(directory, { recursive: true, force: true });
    },
  };
}
