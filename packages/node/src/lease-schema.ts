import type { Database } from "bun:sqlite";

import { type SandboxKind, SandboxKindSchema } from "@cell/contract";

import { immediate } from "./lease-transactions.js";

const MIGRATIONS = [
  `CREATE TABLE leases (
    id TEXT PRIMARY KEY, client TEXT NOT NULL, kind TEXT NOT NULL, class TEXT NOT NULL,
    pool TEXT NOT NULL, slot TEXT NOT NULL, memGiB INTEGER NOT NULL, cpuPct INTEGER NOT NULL,
    createdAtS INTEGER NOT NULL, expiresAtS INTEGER NOT NULL, maxTtlS INTEGER NOT NULL,
    idleTtlS INTEGER, lastActivityS INTEGER NOT NULL, state TEXT NOT NULL,
    reason TEXT, busy INTEGER NOT NULL DEFAULT 0, cleanupPending INTEGER NOT NULL DEFAULT 0
  ) STRICT;
  CREATE UNIQUE INDEX occupied_slots ON leases (pool, slot)
    WHERE state = 'active' OR cleanupPending = 1;
  CREATE INDEX client_leases ON leases (client, id);
  CREATE TABLE retired (
    pool TEXT NOT NULL, slot TEXT NOT NULL, reason TEXT NOT NULL, atS INTEGER NOT NULL,
    PRIMARY KEY (pool, slot)
  ) STRICT;
  CREATE TABLE events (
    id INTEGER PRIMARY KEY AUTOINCREMENT, leaseId TEXT NOT NULL REFERENCES leases(id),
    client TEXT NOT NULL, kind TEXT NOT NULL, reason TEXT, atS INTEGER NOT NULL, expiresAtS INTEGER
  ) STRICT;
  CREATE INDEX client_events ON events (client, id);`,
];

type LeaseState = "active" | "released" | "expired" | "preempted";
export type ExpiryReason = "absolute" | "idle" | "unit_missing";
export type StoredLease = {
  id: string;
  client: string;
  kind: SandboxKind;
  class: string;
  pool: string;
  slot: string;
  memGiB: number;
  cpuPct: number;
  createdAtS: number;
  expiresAtS: number;
  maxTtlS: number;
  idleTtlS: number | null;
  lastActivityS: number;
  state: LeaseState;
  reason: ExpiryReason | null;
  cleanupPending: boolean;
};

type RawLease = Omit<StoredLease, "cleanupPending"> & { cleanupPending: 0 | 1; busy: number };

const EVENT_KINDS = [
  "acquire",
  "renew",
  "release",
  "expire",
  "preempt",
  "cleaned",
  "retire",
] as const;
export type LeaseEvent = {
  id: number;
  leaseId: string;
  client: string;
  kind: (typeof EVENT_KINDS)[number];
  reason: string | null;
  atS: number;
  expiresAtS: number | null;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

export function isText(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0 && !value.includes("\0");
}

export function isInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value);
}

export function isPositiveInteger(value: unknown): value is number {
  return isInteger(value) && value > 0;
}

function validGrant(row: Record<string, unknown>): boolean {
  return (
    ["id", "client", "class", "pool", "slot"].every((key) => isText(row[key])) &&
    SandboxKindSchema.safeParse(row["kind"]).success &&
    ["memGiB", "cpuPct", "maxTtlS"].every((key) => isPositiveInteger(row[key])) &&
    (row["idleTtlS"] === null || isPositiveInteger(row["idleTtlS"])) &&
    ["createdAtS", "expiresAtS", "lastActivityS"].every((key) => isInteger(row[key]))
  );
}

function validLifecycle(row: Record<string, unknown>): row is RawLease {
  const { state, reason, cleanupPending, busy } = row;
  if ((cleanupPending !== 0 && cleanupPending !== 1) || !isInteger(busy) || busy < 0) {
    return false;
  }
  if (state === "expired") {
    return busy === 0 && (reason === "absolute" || reason === "idle" || reason === "unit_missing");
  }
  if (state === "active") {
    return reason === null && cleanupPending === 0;
  }
  return busy === 0 && reason === null && (state === "released" || state === "preempted");
}

export function parseLease(row: unknown): StoredLease {
  if (!isRecord(row) || !validGrant(row) || !validLifecycle(row)) {
    throw new Error("Invalid stored lease row");
  }
  const { busy: _busy, cleanupPending, ...lease } = row;
  return { ...lease, cleanupPending: cleanupPending === 1 };
}

function validEvent(row: Record<string, unknown>): row is LeaseEvent {
  const { id, leaseId, client, kind, reason, atS, expiresAtS } = row;
  return (
    isPositiveInteger(id) &&
    isText(leaseId) &&
    isText(client) &&
    EVENT_KINDS.some((candidate) => candidate === kind) &&
    (reason === null || isText(reason)) &&
    isInteger(atS) &&
    (expiresAtS === null || isInteger(expiresAtS))
  );
}

export function parseEvent(row: unknown): LeaseEvent {
  if (!isRecord(row) || !validEvent(row)) {
    throw new Error("Invalid lease event row");
  }
  return row;
}

function schemaVersion(db: Database): number {
  const row: unknown = db.query("PRAGMA user_version").get();
  if (!isRecord(row) || !isInteger(row["user_version"]) || row["user_version"] < 0) {
    throw new Error("Invalid lease database schema version");
  }
  const version = row["user_version"];
  if (version > MIGRATIONS.length) {
    throw new Error(`Unsupported lease database schema version ${String(version)}`);
  }
  return version;
}

export function migrate(db: Database): void {
  if (schemaVersion(db) === MIGRATIONS.length) {
    return;
  }
  immediate(db, () => {
    const version = schemaVersion(db);
    for (const [index, sql] of MIGRATIONS.entries()) {
      if (index >= version) {
        db.run(sql);
        db.run(`PRAGMA user_version = ${String(index + 1)}`);
      }
    }
  });
}
