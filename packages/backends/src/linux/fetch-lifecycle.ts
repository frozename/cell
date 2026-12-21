import type { CommandRequest, CommandResult, ExitProvenCommandResult } from "./process.js";
import type { OrphanVolumeRemoval } from "./tmpfs-volumes.js";

import { fetchUnitName } from "./fetch-argv.js";
import { type OrphanFetchRemovalResult, removeDependencyFetchContainer } from "./fetch-unit.js";
import { waitWithin } from "./process.js";
import { leaseIdFromFetchUnitName } from "./validation.js";

interface FetchLifecycleCommands {
  readonly base: (argv: readonly string[], extras?: Partial<CommandRequest>) => CommandRequest;
  readonly run: (request: CommandRequest) => Promise<CommandResult>;
}

interface FetchLifecycleOptions {
  readonly commands: FetchLifecycleCommands;
  /** Whether the lease can use a dependency fetch right now. */
  readonly open: (leaseId: string) => boolean;
  readonly retire: (leaseId: string) => void;
}

interface FetchRegistration {
  reclaim?: () => Promise<void>;
  creating?: Promise<void>;
  createExit?: Promise<number>;
  createExitUntracked?: boolean;
  removalDispatched?: boolean;
  removing?: Promise<void>;
}

interface Reservation {
  readonly settled: Promise<undefined>;
  blocked: boolean;
}

interface FetchRemovalClaim {
  readonly release: () => void;
  readonly hold: (exit: Promise<number> | undefined) => void;
}

const FETCH_CREATE_EXIT_WAIT_MS = 1_000;
// A fill may refuse rather than wait for the worst removal chain; every removal child already
// carries its own deadline, and the reservation is released as soon as cleanup finishes.
const FETCH_REMOVAL_RESERVATION_WAIT_MS = 60_000;

export class FetchLifecycle {
  private readonly options: FetchLifecycleOptions;
  private readonly fetchUnits = new Map<string, FetchRegistration>();
  private readonly fetchRemovalReservations = new Map<string, Reservation>();
  private readonly pendingFetchReclaims = new Set<() => Promise<void>>();

  constructor(options: FetchLifecycleOptions) {
    this.options = options;
  }

  fetchOpen(leaseId: string): boolean {
    return this.options.open(leaseId);
  }

  readonly fetchRegistered = (leaseId: string): boolean => this.fetchUnits.has(leaseId);

  assertNoFetch(leaseId: string): void {
    if (this.fetchUnits.has(leaseId)) throw new Error("dependency fetch already running");
  }

  fetchUnitInFlight(unit: string): boolean {
    for (const leaseId of this.fetchUnits.keys()) {
      if (fetchUnitName(leaseId) === unit) return true;
    }
    return false;
  }

  private claimFetchRemoval(
    leaseId: string,
    eligible?: () => boolean,
  ): FetchRemovalClaim | undefined {
    if (this.fetchRemovalReservations.has(leaseId) || eligible?.() === false) return undefined;
    const gate = Promise.withResolvers<undefined>();
    const reservation: Reservation = { settled: gate.promise, blocked: false };
    let terminal = false;
    const finish = (): void => {
      if (this.fetchRemovalReservations.get(leaseId) === reservation)
        this.fetchRemovalReservations.delete(leaseId);
      gate.resolve(undefined);
    };
    const block = (): void => {
      reservation.blocked = true;
      gate.resolve(undefined);
    };
    const claim: FetchRemovalClaim = {
      release: (): void => {
        if (terminal) return;
        terminal = true;
        finish();
      },
      hold: (exit): void => {
        if (terminal) return;
        terminal = true;
        if (exit === undefined) {
          block();
          return;
        }
        void exit.then(
          (): void => {
            finish();
          },
          (): void => {
            block();
          },
        );
      },
    };
    this.fetchRemovalReservations.set(leaseId, reservation);
    return claim;
  }

  private async acquireFetchRemoval(leaseId: string): Promise<FetchRemovalClaim> {
    for (;;) {
      const active = this.fetchRemovalReservations.get(leaseId);
      if (active?.blocked === true)
        throw new Error("dependency fetch unit cleanup could not be proven");
      const claim = this.claimFetchRemoval(leaseId);
      if (claim !== undefined) return claim;
      if (active !== undefined) await active.settled;
    }
  }

  async beginFetch(leaseId: string): Promise<string> {
    const name = fetchUnitName(leaseId);
    const deadline = Date.now() + FETCH_REMOVAL_RESERVATION_WAIT_MS;
    for (;;) {
      if (!this.options.open(leaseId)) throw new Error("isolation lease is closed");
      if (this.fetchUnits.has(leaseId)) throw new Error("dependency fetch already running");
      const active = this.fetchRemovalReservations.get(leaseId);
      if (active === undefined) {
        this.fetchUnits.set(leaseId, {});
        return name;
      }
      if (active.blocked) throw new Error("dependency fetch unit cleanup could not be proven");
      const remaining = deadline - Date.now();
      if (remaining <= 0 || !(await waitWithin(active.settled, remaining)))
        throw new Error("dependency fetch unit cleanup is still in progress");
    }
  }

  async removeFetchUnit(leaseId: string): Promise<void> {
    const claim = await this.acquireFetchRemoval(leaseId);
    try {
      await this.removeFetchUnitExclusive(leaseId, claim);
    } finally {
      claim.release();
    }
  }

  private async removeFetchUnitExclusive(leaseId: string, claim: FetchRemovalClaim): Promise<void> {
    let removal;
    try {
      removal = await removeDependencyFetchContainer(this.options.commands, fetchUnitName(leaseId));
    } catch {
      removal = { state: "unsettled" as const, exit: undefined };
    }
    if (removal.state === "unsettled") claim.hold(removal.exit);
    else claim.release();
    if (removal.state === "removed") return;
    this.options.retire(leaseId);
    throw new Error("slot must be retired: fetch unit removal could not be proven");
  }

  createFetchUnit(
    leaseId: string,
    create: (trackExit: NonNullable<CommandRequest["trackExit"]>) => Promise<CommandResult>,
  ): Promise<CommandResult> {
    const unit = this.fetchUnits.get(leaseId);
    if (unit === undefined || unit.removing !== undefined)
      throw new Error("dependency fetch is not open for create");
    const created = create((exit) => {
      unit.createExit = exit;
    });
    unit.creating = created.then(
      (result) => {
        if (result.timedOut && unit.createExit === undefined) unit.createExitUntracked = true;
      },
      () => undefined,
    );
    return created;
  }

  async endFetch(leaseId: string, reclaimIfUnproven?: () => Promise<void>): Promise<void> {
    const unit = this.fetchUnits.get(leaseId);
    if (unit === undefined) return;
    const removing = (unit.removing ??= this.finishFetchRemoval(leaseId, unit));
    try {
      await removing;
    } catch (error) {
      // Record the skipped cleanup before allowing another removal attempt.
      if (reclaimIfUnproven !== undefined) unit.reclaim = reclaimIfUnproven;
      if (unit.removing === removing) delete unit.removing;
      throw error;
    }
  }

  async removeOrphanFetchUnit(name: string): Promise<OrphanFetchRemovalResult> {
    const leaseId = leaseIdFromFetchUnitName(name);
    if (leaseId === undefined) return "skipped";
    const unit = this.fetchUnits.get(leaseId);
    if (unit !== undefined) return await this.removeRegisteredOrphan(leaseId, unit);
    const claim = this.claimFetchRemoval(leaseId);
    if (claim === undefined) return "skipped";
    try {
      const removal = await removeDependencyFetchContainer(this.options.commands, name);
      if (removal.state === "unsettled") claim.hold(removal.exit);
      return removal.state === "removed" ? "removed" : "unproven";
    } catch {
      claim.hold(undefined);
      return "unproven";
    } finally {
      claim.release();
    }
  }

  private async removeRegisteredOrphan(
    leaseId: string,
    unit: FetchRegistration,
  ): Promise<OrphanFetchRemovalResult> {
    if (unit.reclaim === undefined) return "owned";
    return await this.endFetch(leaseId).then(
      () => "removed",
      () => (unit.removalDispatched === true ? "unproven" : "skipped"),
    );
  }

  private async finishFetchRemoval(leaseId: string, unit: FetchRegistration): Promise<void> {
    const claim = await this.acquireFetchRemoval(leaseId);
    try {
      // The management deadline can settle the create request before the child stops mutating storage.
      await unit.creating;
      if (!(await this.fetchCreateExited(unit))) {
        this.options.retire(leaseId);
        throw new Error("slot must be retired: fetch unit create process exit could not be proven");
      }
      unit.removalDispatched = true;
      await this.removeFetchUnitExclusive(leaseId, claim);
      if (unit.reclaim !== undefined) await this.reclaimFetchResidue(unit.reclaim);
      this.fetchUnits.delete(leaseId);
    } finally {
      claim.release();
    }
  }

  private async fetchCreateExited(unit: FetchRegistration): Promise<boolean> {
    if (unit.createExitUntracked === true) return false;
    if (unit.createExit === undefined) return true;
    return await waitWithin(unit.createExit, FETCH_CREATE_EXIT_WAIT_MS).catch(() => false);
  }

  async sweepFetchResidue(): Promise<void> {
    for (const reclaim of [...this.pendingFetchReclaims]) {
      if (this.pendingFetchReclaims.delete(reclaim)) await this.reclaimFetchResidue(reclaim);
    }
    // Unlike startup, the probe can run alongside fills. Only retry abandoned units.
    for (const [leaseId, unit] of [...this.fetchUnits]) {
      if (unit.reclaim === undefined || this.fetchUnits.get(leaseId) !== unit) continue;
      if ((await this.removeOrphanFetchUnit(fetchUnitName(leaseId))) !== "removed")
        console.error("Orphan dependency fetch removal could not be proven");
    }
  }

  async removeSweepVolume(
    _name: string,
    unit: string,
    remove: () => Promise<ExitProvenCommandResult | undefined>,
  ): Promise<OrphanVolumeRemoval> {
    const leaseId = leaseIdFromFetchUnitName(unit);
    if (leaseId === undefined) return (await remove()) === undefined ? "removed" : "failed";
    const claim = this.claimFetchRemoval(leaseId, () => !this.fetchUnits.has(leaseId));
    if (claim === undefined) return "skipped";
    try {
      const failure = await remove();
      if (failure !== undefined && !failure.exitProven) claim.hold(failure.exit);
      return failure === undefined ? "removed" : "failed";
    } catch (error) {
      claim.hold(undefined);
      throw error;
    } finally {
      claim.release();
    }
  }

  private async reclaimFetchResidue(reclaim: () => Promise<void>): Promise<void> {
    try {
      await reclaim();
    } catch (error) {
      const detail = error instanceof Error ? error.message : "unknown failure";
      console.error(
        "Dependency fetch residue removal failed; will retry on orphan volume sweep: " + detail,
      );
      this.pendingFetchReclaims.add(reclaim);
    }
  }
}
