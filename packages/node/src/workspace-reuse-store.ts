import type { SandboxKind } from "@cell/contract";
import type { WorkspaceTreeUsage } from "@cell/executor";
import type { Database } from "bun:sqlite";

import { isInteger, isText, parseLease, type StoredLease } from "./lease-schema.js";
import { immediate } from "./lease-transactions.js";
import { FORGET_MANIFEST, LEGACY_BLOCKER, noInflightMove } from "./workspace-gc-store.js";

/**
 * How long a donor's measured size is reused. An ended donor's tree does not
 * change while it is unclaimed, so the window only bounds how stale a skip can
 * be; a cached size can only skip a donor, never admit one.
 */
export const DONOR_USAGE_TTL_S = 300;

const DONOR_STATES = ["released", "expired", "preempted"] as const;
export type ReuseDonorState = (typeof DONOR_STATES)[number];
/** The adopter's placement; a donor is only taken from the same flavour and class. */
export type ReusePlacement = { readonly flavour: string; readonly classId: string };
/** A move marker past its grace period, with the lease whose names it reserves. */
export type InflightMove = { readonly lease: StoredLease; readonly atS: number };
export type ReuseClaim = {
  readonly donorId: string;
  readonly donorState: ReuseDonorState;
  readonly endedAtS: number;
  readonly needsRevalidation: boolean;
};

type DonorKey = ReusePlacement & {
  readonly client: string;
  readonly kind: SandboxKind;
  readonly workspaceKey: string;
};

type Donor = {
  readonly id: string;
  readonly state: ReuseDonorState;
  readonly endedAtS: number;
  readonly expiresAtS: number;
  readonly tainted: boolean;
};

type RawDonor = {
  readonly id: unknown;
  readonly state: unknown;
  readonly endedAtS: unknown;
  readonly expiresAtS: unknown;
  readonly tainted: unknown;
};

// The newest ended owner of the key that no other claimer holds: reuse marks
// movedTo, GC records a workspace_gc row, and either excludes the donor. The
// match is on the stored columns, never the key hash alone, and on the same
// flavour and class: another placement may resolve another backend root.
const NEWEST_DONOR = `
  SELECT l.id, l.state, l.endedAtS, l.expiresAtS, l.tainted FROM leases AS l
  WHERE l.client = $client AND l.kind = $kind AND l.workspaceKey = $workspaceKey
    AND l.flavour = $flavour AND l.class = $classId
    AND l.workspaceOwned = 1 AND l.state IN ('released', 'expired', 'preempted')
    AND l.cleanupPending = 0 AND l.endedAtS IS NOT NULL AND l.movedTo IS NULL
    AND NOT EXISTS (SELECT 1 FROM workspace_gc AS g WHERE g.leaseId = l.id)
    AND ${noInflightMove("l.id")}
  ORDER BY l.endedAtS DESC, l.id DESC LIMIT 1
`;

const ADOPT = `
  UPDATE leases SET movedTo = $target, adoptedAtS = $now,
    needsRevalidation = CASE WHEN state IN ('expired', 'preempted') THEN 1 ELSE 0 END
  WHERE id = $donor AND movedTo IS NULL
`;

const UNOWN_TARGET = "UPDATE leases SET workspaceOwned = 0 WHERE id = $target";

const TAINT_CLAIM = `
  UPDATE leases SET tainted = 1 WHERE id = $donor AND movedTo = $target
`;

const RELEASE_CLAIM = `
  UPDATE leases SET movedTo = NULL, adoptedAtS = NULL, needsRevalidation = NULL,
    tainted = CASE WHEN $tainted THEN 1 ELSE tainted END
  WHERE id = $donor AND movedTo = $target
`;

// The .quarantine sentinel can never be a lease id (isSafeId rejects it), so a
// donor holding it is unreachable by claims and by ordinary GC eligibility.
const QUARANTINE_CLAIM = `
  UPDATE leases SET movedTo = '.quarantine', tainted = 1
  WHERE id = $donor AND movedTo = $target
`;

const QUARANTINE_LEASE = `
  UPDATE leases SET movedTo = '.quarantine', tainted = 1
  WHERE id = $id AND movedTo IS NULL
`;

// Only a ready manifest is a hint; LeaseStore keeps it past the end for reuse.
const DONOR_MANIFEST = `SELECT manifest FROM workspaces WHERE leaseId = $donor AND ready = 1`;
const DONOR_VIEWS = `SELECT v.views FROM workspace_views AS v
  JOIN workspaces AS w ON w.leaseId = v.leaseId WHERE v.leaseId = $donor AND w.ready = 1`;
const INHERIT_VIEWS = `
  INSERT INTO workspace_views (leaseId, views)
  SELECT $target, d.views FROM workspace_views AS d WHERE d.leaseId = $donor
    AND EXISTS (SELECT 1 FROM workspaces WHERE leaseId = $target)
    AND EXISTS (SELECT 1 FROM leases WHERE id = $donor AND movedTo = $target)
  ON CONFLICT (leaseId) DO NOTHING`;

function decodeDonor(row: RawDonor): Donor {
  const state = DONOR_STATES.find((candidate) => candidate === row.state);
  if (
    !isText(row.id) ||
    state === undefined ||
    !isInteger(row.endedAtS) ||
    !isInteger(row.expiresAtS)
  ) {
    throw new Error("Invalid reuse donor row");
  }
  return {
    id: row.id,
    state,
    endedAtS: row.endedAtS,
    expiresAtS: row.expiresAtS,
    tainted: row.tainted === 1,
  };
}

export class WorkspaceReuseStore {
  private readonly db: Database;
  private readonly clock: () => number;
  private readonly policy: { readonly retainS: number };

  constructor(db: Database, clock: () => number, policy: { readonly retainS: number }) {
    this.db = db;
    this.clock = clock;
    this.policy = policy;
  }

  claimForReuse(
    client: string,
    kind: SandboxKind,
    workspaceKey: string,
    newLeaseId: string,
    placement: ReusePlacement,
  ): ReuseClaim | undefined {
    if (!isText(newLeaseId)) {
      throw new Error("Invalid reuse target lease id");
    }
    return immediate(this.db, () =>
      this.claim({ client, kind, workspaceKey, ...placement }, newLeaseId, this.clock()),
    );
  }

  private claim(key: DonorKey, newLeaseId: string, now: number): ReuseClaim | undefined {
    if (this.db.query(`SELECT 1 WHERE ${LEGACY_BLOCKER}`).get() !== null) {
      return undefined;
    }
    const donor = this.newestDonor(key);
    if (donor === null) {
      return undefined;
    }
    if (donor.id === newLeaseId) {
      throw new Error("Reuse target id collides with the donor lease");
    }
    if (!this.adoptable(donor, now)) {
      return undefined;
    }
    // The lease is unowned from acquire, and restating that fence in this write
    // transaction keeps a claimed pre-provisioning crash from becoming a donor.
    this.db.query<never, Record<string, string>>(UNOWN_TARGET).run({ target: newLeaseId });
    const { changes } = this.db
      .query<never, Record<string, string | number>>(ADOPT)
      .run({ target: newLeaseId, now, donor: donor.id });
    if (changes !== 1) {
      return undefined;
    }
    return {
      donorId: donor.id,
      donorState: donor.state,
      endedAtS: donor.endedAtS,
      needsRevalidation: donor.state !== "released",
    };
  }

  /**
   * Undo an adoption claim. A tainted release also marks the donor so no later
   * claim can select it; ordinary GC then reaps the tree at its original path.
   */
  releaseClaim(donorId: string, newLeaseId: string, options: { readonly tainted: boolean }): void {
    immediate(this.db, () => {
      const { changes } = this.db
        .query<never, Record<string, string | number>>(RELEASE_CLAIM)
        .run({ donor: donorId, target: newLeaseId, tainted: options.tainted ? 1 : 0 });
      if (changes === 1 && options.tainted) this.forgetManifest(donorId);
    });
  }

  /**
   * Persist donor-side suspicion before touching the tree. If the process dies before
   * the quarantine rename, the stale-claim pass can tell this apart from a claim that
   * never reached revalidation and must be released untainted.
   */
  taintClaim(donorId: string, newLeaseId: string): void {
    immediate(this.db, () => {
      const { changes } = this.db
        .query<never, Record<string, string>>(TAINT_CLAIM)
        .run({ donor: donorId, target: newLeaseId });
      if (changes !== 1) throw new Error("Missing reuse claim");
    });
  }

  /** Point the claim at the GC quarantine pass. Only valid while this lease holds the claim. */
  markQuarantined(donorId: string, newLeaseId: string): void {
    immediate(this.db, () => {
      const { changes } = this.db
        .query<never, Record<string, string>>(QUARANTINE_CLAIM)
        .run({ donor: donorId, target: newLeaseId });
      if (changes === 1) this.forgetManifest(donorId);
    });
  }

  /**
   * The rename landed: the donor's manifest hint is spent while the claim stays
   * as the record. Its recorded member views travel with the tree, because their
   * empty mountpoints did; they only extend the adopter's retained record and
   * never become managed views of its unit until its own exposure binds them.
   */
  markAdopted(donorId: string, newLeaseId: string): void {
    immediate(this.db, () => {
      const params = { donor: donorId, target: newLeaseId };
      this.db.query<never, Record<string, string>>(INHERIT_VIEWS).run(params);
      this.db
        .query<never, Record<string, string>>(
          `DELETE FROM workspaces WHERE leaseId = $donor
            AND EXISTS (SELECT 1 FROM leases WHERE id = $donor AND movedTo = $target)`,
        )
        .run(params);
    });
  }

  private forgetManifest(id: string): void {
    this.db.query<never, Record<string, string>>(FORGET_MANIFEST).run({ id });
  }

  /**
   * Quarantine the lease's own row after its tree was renamed under its id:
   * a fence failure means the adopted tree is suspect and must not be donated.
   */
  markLeaseQuarantined(id: string): void {
    this.db.query<never, Record<string, string>>(QUARANTINE_LEASE).run({ id });
  }

  /**
   * The member views the donor's leases last bound, recorded at lease end with
   * its manifest hint and forgotten with it. Anything but a list of strings is
   * no record: revalidation then accepts only the root mountpoint.
   */
  donorViews(donorId: string): readonly string[] {
    const row = this.db
      .query<{ readonly views: unknown }, Record<string, string>>(DONOR_VIEWS)
      .get({ donor: donorId });
    if (row === null || !isText(row.views)) return [];
    try {
      const views: unknown = JSON.parse(row.views);
      return Array.isArray(views) ? views.filter(isText) : [];
    } catch {
      return [];
    }
  }

  /**
   * Reserve every name a tree move touches before its helper starts. The marker
   * outlives the call whenever the helper's exit is not confirmed, including a
   * crash mid-move, and keeps GC away from those names until it is cleared.
   */
  beginMove(ids: readonly string[]): void {
    immediate(this.db, () => {
      const now = this.clock();
      for (const id of ids)
        this.db.run(
          `INSERT INTO workspace_move (leaseId, atS) VALUES (?, ?)
          ON CONFLICT (leaseId) DO UPDATE SET atS = excluded.atS, failures = 0`,
          [id, now],
        );
    });
  }

  /** The helper's exit was confirmed: the rename landed or never will. */
  endMove(ids: readonly string[]): void {
    immediate(this.db, () => {
      for (const id of ids) this.db.run("DELETE FROM workspace_move WHERE leaseId = ?", [id]);
    });
  }

  /**
   * Markers older than the grace period for the lease scope, fewest failed
   * passes first and then oldest: a marker that keeps failing yields its place
   * in the bounded window, so it never starves one that can be cleared.
   */
  expiredMoves(client: string | null, graceS: number, limit: number): InflightMove[] {
    return this.db
      .query<Record<string, unknown>, Record<string, string | number | null>>(
        `SELECT l.*, m.atS AS moveAtS FROM workspace_move AS m JOIN leases AS l ON l.id = m.leaseId
        WHERE m.atS <= $before AND ($client IS NULL OR l.client = $client)
        ORDER BY m.failures, m.atS, m.leaseId LIMIT $limit`,
      )
      .all({ before: this.clock() - graceS, client, limit })
      .map(({ moveAtS, ...row }) => {
        if (!isInteger(moveAtS)) throw new Error("Invalid workspace move marker");
        return { lease: parseLease(row), atS: moveAtS };
      });
  }

  /** Count a pass that could not locate the name; returns the marker's total, or 0 if re-reserved. */
  moveFailed(id: string, atS: number): number {
    const row = this.db
      .query<{ readonly failures: unknown }, [string, number]>(
        `UPDATE workspace_move SET failures = failures + 1 WHERE leaseId = ? AND atS = ?
        RETURNING failures`,
      )
      .get(id, atS);
    return row !== null && isInteger(row.failures) ? row.failures : 0;
  }

  /** Clear a marker only if no newer move re-reserved the name meanwhile. */
  clearMove(id: string, atS: number): void {
    this.db.run("DELETE FROM workspace_move WHERE leaseId = ? AND atS = ?", [id, atS]);
  }

  /** The donor's size measured within DONOR_USAGE_TTL_S, if any. */
  recentDonorUsage(donorId: string): WorkspaceTreeUsage | undefined {
    const row = this.db
      .query<{ readonly bytes: unknown; readonly inodes: unknown }, [string, number]>(
        "SELECT bytes, inodes FROM workspace_donor_usage WHERE leaseId = ? AND atS > ?",
      )
      .get(donorId, this.clock() - DONOR_USAGE_TTL_S);
    if (row === null || !isInteger(row.bytes) || !isInteger(row.inodes)) return undefined;
    return { bytes: row.bytes, inodes: row.inodes };
  }

  recordDonorUsage(donorId: string, usage: WorkspaceTreeUsage): void {
    this.db.run(
      `INSERT INTO workspace_donor_usage (leaseId, bytes, inodes, atS) VALUES (?, ?, ?, ?)
      ON CONFLICT (leaseId) DO UPDATE SET bytes = excluded.bytes, inodes = excluded.inodes,
        atS = excluded.atS`,
      [donorId, usage.bytes, usage.inodes, this.clock()],
    );
  }

  /** The donor's last committed manifest, parsed as unknown and never trusted. */
  donorManifest(donorId: string): unknown {
    const row = this.db
      .query<{ readonly manifest: unknown }, Record<string, string>>(DONOR_MANIFEST)
      .get({ donor: donorId });
    if (row === null || !isText(row.manifest)) return undefined;
    try {
      return JSON.parse(row.manifest);
    } catch {
      return undefined;
    }
  }

  private newestDonor(key: DonorKey): Donor | null {
    const row = this.db.query<RawDonor, DonorKey>(NEWEST_DONOR).get(key);
    return row === null ? null : decodeDonor(row);
  }

  // Per-key cap: only the newest donor is adoptable, never an older duplicate.
  private adoptable(donor: Donor, now: number): boolean {
    if (donor.tainted) {
      return false;
    }
    if (donor.endedAtS <= now - this.policy.retainS) {
      return false;
    }
    return donor.state !== "preempted" || donor.expiresAtS <= now;
  }
}
