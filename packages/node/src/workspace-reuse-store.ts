import type { SandboxKind } from "@cell/contract";
import type { Database } from "bun:sqlite";

import { isInteger, isText } from "./lease-schema.js";
import { immediate } from "./lease-transactions.js";
import { LEGACY_BLOCKER } from "./workspace-gc-store.js";

const DONOR_STATES = ["released", "expired", "preempted"] as const;
export type ReuseDonorState = (typeof DONOR_STATES)[number];
export type ReuseClaim = {
  readonly donorId: string;
  readonly donorState: ReuseDonorState;
  readonly endedAtS: number;
  readonly needsRevalidation: boolean;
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
// match is on the stored columns, never the key hash alone.
const NEWEST_DONOR = `
  SELECT l.id, l.state, l.endedAtS, l.expiresAtS, l.tainted FROM leases AS l
  WHERE l.client = $client AND l.kind = $kind AND l.workspaceKey = $workspaceKey
    AND l.workspaceOwned = 1 AND l.state IN ('released', 'expired', 'preempted')
    AND l.cleanupPending = 0 AND l.endedAtS IS NOT NULL AND l.movedTo IS NULL
    AND NOT EXISTS (SELECT 1 FROM workspace_gc AS g WHERE g.leaseId = l.id)
  ORDER BY l.endedAtS DESC, l.id DESC LIMIT 1
`;

const ADOPT = `
  UPDATE leases SET movedTo = $target, adoptedAtS = $now,
    needsRevalidation = CASE WHEN state IN ('expired', 'preempted') THEN 1 ELSE 0 END
  WHERE id = $donor AND movedTo IS NULL
`;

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
  ): ReuseClaim | undefined {
    if (!isText(newLeaseId)) {
      throw new Error("Invalid reuse target lease id");
    }
    return immediate(this.db, () =>
      this.claim(client, kind, workspaceKey, newLeaseId, this.clock()),
    );
  }

  private claim(
    client: string,
    kind: SandboxKind,
    workspaceKey: string,
    newLeaseId: string,
    now: number,
  ): ReuseClaim | undefined {
    if (this.db.query(`SELECT 1 WHERE ${LEGACY_BLOCKER}`).get() !== null) {
      return undefined;
    }
    const donor = this.newestDonor(client, kind, workspaceKey);
    if (donor === null) {
      return undefined;
    }
    if (donor.id === newLeaseId) {
      throw new Error("Reuse target id collides with the donor lease");
    }
    if (!this.adoptable(donor, now)) {
      return undefined;
    }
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

  private newestDonor(client: string, kind: SandboxKind, workspaceKey: string): Donor | null {
    const row = this.db
      .query<RawDonor, Record<string, string>>(NEWEST_DONOR)
      .get({ client, kind, workspaceKey });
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
