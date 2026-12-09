import { Database } from "bun:sqlite";

export {
  type ControlCredentialVerifier,
  type ControlSignatureAlgorithm,
  decodeControlClaims,
  type ExecTokenVerification,
  isCredentialValue,
  loadExecTokenSecret,
  mintExecToken,
  redactCredentials,
  verifyControlCredential,
  verifyExecToken,
} from "./credentials.js";

export type LeaseState = "active" | "released" | "expired" | "preempted";
export type Lease = {
  id: string;
  client: string;
  kind: string;
  classId: string;
  pool: string;
  slot: string;
  epoch: number;
  createdAt: number;
  expiresAt: number;
  maxTtl: number;
  idleTtl: number | null;
  lastActivity: number;
  state: LeaseState;
  reason: string | null;
};
export type Acquire = {
  id: string;
  client: string;
  kind: string;
  classId: string;
  pool: string;
  slot: string;
  epoch: number;
  ttl: number;
  maxTtl: number;
  idleTtl: number | null;
  maxConcurrent: number;
};

export class LeaseStore {
  private readonly db: Database;
  private readonly clock: () => number;

  constructor(path: string, clock: () => number, liveUnits: () => ReadonlySet<string>) {
    this.clock = clock;
    this.db = new Database(path, { create: true });
    this.db.run("PRAGMA busy_timeout = 10000");
    this.db.run("PRAGMA journal_mode = WAL");
    this.db.run(`CREATE TABLE IF NOT EXISTS leases (
      id TEXT PRIMARY KEY, client TEXT NOT NULL, kind TEXT NOT NULL, classId TEXT NOT NULL,
      pool TEXT NOT NULL, slot TEXT NOT NULL, epoch INTEGER NOT NULL, createdAt INTEGER NOT NULL,
      expiresAt INTEGER NOT NULL, maxTtl INTEGER NOT NULL, idleTtl INTEGER, lastActivity INTEGER NOT NULL,
      state TEXT NOT NULL, reason TEXT, busy INTEGER NOT NULL DEFAULT 0
    )`);
    this.db.run("CREATE TABLE IF NOT EXISTS retired (slot TEXT PRIMARY KEY)");
    this.transaction(() => {
      const live = liveUnits();
      this.expireDue();
      for (const lease of this.rows("SELECT * FROM leases WHERE state = 'active'")) {
        if (!live.has(lease.id)) this.end(lease.id, "expired", "unit_missing");
      }
    });
  }

  private transaction<T>(operation: () => T): T {
    this.db.run("BEGIN IMMEDIATE");
    try {
      const result = operation();
      this.db.run("COMMIT");
      return result;
    } catch (error) {
      this.db.run("ROLLBACK");
      throw error;
    }
  }
  private rows(sql: string, ...values: string[]): Lease[] {
    return this.db.query<Lease, string[]>(sql).all(...values);
  }
  private end(id: string, state: LeaseState, reason: string | null): boolean {
    return (
      this.db
        .query("UPDATE leases SET state = ?, reason = ? WHERE id = ? AND state = 'active'")
        .run(state, reason, id).changes === 1
    );
  }
  private expireDue(): void {
    const now = this.clock();
    this.db
      .query(
        "UPDATE leases SET state = 'expired', reason = 'absolute' WHERE state = 'active' AND expiresAt <= ?",
      )
      .run(now);
    this.db
      .query(
        "UPDATE leases SET state = 'expired', reason = 'idle' WHERE state = 'active' AND busy = 0 AND idleTtl IS NOT NULL AND lastActivity + idleTtl <= ?",
      )
      .run(now);
  }
  acquire(input: Acquire): boolean {
    return this.transaction(() => {
      this.expireDue();
      const count = this.db
        .query<{ count: number }, [string]>(
          "SELECT COUNT(*) AS count FROM leases WHERE pool = ? AND state = 'active'",
        )
        .get(input.pool);
      const retired = this.db.query("SELECT slot FROM retired WHERE slot = ?").get(input.slot);
      const occupied = this.db
        .query("SELECT id FROM leases WHERE slot = ? AND state = 'active'")
        .get(input.slot);
      if (
        count === null ||
        count.count >= input.maxConcurrent ||
        retired !== null ||
        occupied !== null
      )
        return false;
      const now = this.clock();
      return (
        this.db
          .query(
            "INSERT OR IGNORE INTO leases (id, client, kind, classId, pool, slot, epoch, createdAt, expiresAt, maxTtl, idleTtl, lastActivity, state) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active')",
          )
          .run(
            input.id,
            input.client,
            input.kind,
            input.classId,
            input.pool,
            input.slot,
            input.epoch,
            now,
            now + Math.min(input.ttl, input.maxTtl),
            input.maxTtl,
            input.idleTtl,
            now,
          ).changes === 1
      );
    });
  }
  renew(id: string, client: string, ttl: number): number | null {
    return this.transaction(() => {
      this.expireDue();
      const lease = this.rows(
        "SELECT * FROM leases WHERE id = ? AND client = ? AND state = 'active'",
        id,
        client,
      )[0];
      if (lease === undefined) return null;
      const expiry = Math.min(
        lease.createdAt + lease.maxTtl,
        Math.max(lease.expiresAt, this.clock() + ttl),
      );
      this.db.query("UPDATE leases SET expiresAt = ? WHERE id = ?").run(expiry, id);
      return expiry;
    });
  }
  touch(id: string): boolean {
    return this.transaction(() => {
      this.expireDue();
      return (
        this.db
          .query("UPDATE leases SET lastActivity = ? WHERE id = ? AND state = 'active'")
          .run(this.clock(), id).changes === 1
      );
    });
  }
  release(id: string): boolean {
    return this.transaction(() => {
      this.expireDue();
      return this.end(id, "released", null);
    });
  }
  preempt(id: string): boolean {
    return this.transaction(() => {
      this.expireDue();
      return this.end(id, "preempted", null);
    });
  }
  retireSlot(slot: string): void {
    this.transaction(() => {
      this.db.query("INSERT OR IGNORE INTO retired VALUES (?)").run(slot);
    });
  }
  expirySweep(): void {
    this.transaction(() => {
      this.expireDue();
    });
  }
  list(): Lease[] {
    return this.rows(
      "SELECT id, client, kind, classId, pool, slot, epoch, createdAt, expiresAt, maxTtl, idleTtl, lastActivity, state, reason FROM leases ORDER BY id",
    );
  }
  beginActivity(id: string): boolean {
    return this.transaction(() => {
      this.expireDue();
      return (
        this.db.query("UPDATE leases SET busy = busy + 1 WHERE id = ? AND state = 'active'").run(id)
          .changes === 1
      );
    });
  }
  finishActivity(id: string, success: boolean): boolean {
    return this.transaction(() => {
      this.expireDue();
      return (
        this.db
          .query(
            "UPDATE leases SET busy = busy - 1, lastActivity = CASE WHEN ? THEN ? ELSE lastActivity END WHERE id = ? AND state = 'active' AND busy > 0",
          )
          .run(success ? 1 : 0, this.clock(), id).changes === 1
      );
    });
  }
  close(): void {
    this.db.close();
  }
}
