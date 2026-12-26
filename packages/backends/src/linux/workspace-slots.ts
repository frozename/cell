import { randomUUID } from "node:crypto";
import { constants, type Stats } from "node:fs";
import {
  type FileHandle,
  lstat,
  mkdir,
  open,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  rmdir,
  stat,
} from "node:fs/promises";
import { dirname } from "node:path";

import type { WorkspaceSlotConfig, WorkspaceSlotEntry } from "./types.js";

import { BackendConfigError } from "./backend-config-error.js";
import { confinedIO } from "./dependency-cache.js";
import { confinedPath, isSafeId, realPath } from "./validation.js";

/**
 * A fixed pool of provisioned workspace slot directories. Each slot carries one filesystem
 * project ID with hard block and inode limits assigned by provisioning, so the quota covers the
 * slot's workspace and its staging directory together and a rename never crosses a project
 * boundary. The backend never assigns a project ID and never creates a slot directory: it binds
 * leases to slots provisioning already created, and a directory the backend created could never
 * carry a quota.
 */
export interface WorkspaceSlotBinding {
  readonly slot: string;
  readonly workspace: string;
  readonly stage: string;
}

const BINDINGS_ROOT = ".cell-slots";
const BINDINGS_FILE = "bindings.json";
const BINDINGS_MAX_BYTES = 1_048_576;
const SLOT_LEAF = "workspace";
/** The temporary record names this writer creates: bindings.json.<uuid>. */
const TEMPORARY_RECORD =
  /^bindings\.json\.[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;

/**
 * The persisted slot record: the lease-to-slot bindings, and the quarantine holds keyed by
 * slot. A hold names the lease whose quarantined tree still charges the slot's project; the
 * held slot is unavailable to every lease — including the holder — until the hold is released.
 */
interface SlotRecord {
  readonly bindings: Record<string, string>;
  readonly holds: Record<string, string>;
}

/** Seams the backend supplies and the tests replace. */
export interface WorkspaceSlotInternals {
  /**
   * Reports whether a lease has a tree parked under quarantine, so a legacy record — one
   * written before holds existed — can migrate its binding into a hold on read.
   */
  readonly quarantined?: (leaseId: string) => Promise<boolean>;
  /**
   * Removes the leftover stage under a slot directory from inside the user namespace, on behalf of
   * the lease being bound. Without it the service user removes what it can.
   */
  readonly clearStage?: (slotDirectory: string, leaseId: string) => Promise<void>;
  /**
   * Crash-injection seam: runs after the temporary record is written and fsynced and before
   * the rename commits it, so a test can prove the record survives a crash there untouched.
   */
  readonly beforeCommitRename?: () => void | Promise<void>;
}

/** A slot directory may not be hidden and may not borrow the workspace leaf name. */
function validSlotName(slot: string): boolean {
  return isSafeId(slot) && !slot.startsWith(".") && slot !== SLOT_LEAF;
}

/** A configured slot before the workspaces root is known; the probe resolves it to a directory. */
type SlotSpec = Omit<WorkspaceSlotEntry, "directory">;

/**
 * Every slot needs a unique name. A project ID is required for the probe to verify the slot's
 * quota, so a configured ID must be a positive integer and two slots may never share one: a
 * shared project would pool the slots' usage under a single quota.
 */
export function parseWorkspaceSlots(
  slots: readonly (string | WorkspaceSlotConfig)[],
): readonly SlotSpec[] {
  if (slots.length === 0)
    throw new BackendConfigError("INVALID_OPTION", "workspace slot pool must not be empty");
  const specs: SlotSpec[] = slots.map((slot) =>
    typeof slot === "string"
      ? { name: slot, project: undefined }
      : { name: slot.name, project: slot.project },
  );
  if (new Set(specs.map((spec) => spec.name)).size !== specs.length)
    throw new BackendConfigError("INVALID_OPTION", "duplicate workspace slot");
  if (!specs.every((spec) => validSlotName(spec.name)))
    throw new BackendConfigError("INVALID_OPTION", "invalid workspace slot name");
  for (const spec of specs)
    if (spec.project !== undefined && (!Number.isSafeInteger(spec.project) || spec.project <= 0))
      throw new BackendConfigError("INVALID_OPTION", "invalid workspace slot project id");
  const projects = specs.map((spec) => spec.project).filter((project) => project !== undefined);
  if (new Set(projects).size !== projects.length)
    throw new BackendConfigError("INVALID_OPTION", "duplicate workspace slot project");
  return specs;
}

function isMissing(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}

/** A decoded record, plus whether the file carried the holds field at all: a legacy file did not. */
type DecodedRecord = SlotRecord & { readonly holdsPresent: boolean };

function decodeBindingsField(raw: unknown): Record<string, string> {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw))
    throw new Error("Invalid workspace slot binding record");
  const bindings: Record<string, string> = {};
  for (const [leaseId, slot] of Object.entries(raw as Record<string, unknown>)) {
    if (!isSafeId(leaseId) || typeof slot !== "string" || !validSlotName(slot))
      throw new Error("Invalid workspace slot binding record");
    bindings[leaseId] = slot;
  }
  return bindings;
}

function decodeHoldsField(raw: unknown, bindings: Record<string, string>): Record<string, string> {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw))
    throw new Error("Invalid workspace slot binding record");
  const holds: Record<string, string> = {};
  for (const [slot, leaseId] of Object.entries(raw as Record<string, unknown>)) {
    if (!validSlotName(slot) || typeof leaseId !== "string" || !isSafeId(leaseId))
      throw new Error("Invalid workspace slot binding record");
    // A held slot is never bound: the hold replaced the binding when the quarantine moved it.
    if (Object.values(bindings).includes(slot))
      throw new Error("Invalid workspace slot binding record");
    holds[slot] = leaseId;
  }
  return holds;
}

function decodeRecord(contents: string): DecodedRecord {
  const parsed: unknown = JSON.parse(contents);
  if (typeof parsed !== "object" || parsed === null || !("bindings" in parsed))
    throw new Error("Invalid workspace slot binding record");
  const fields = parsed as Record<string, unknown>;
  const bindings = decodeBindingsField(fields["bindings"]);
  const holdsPresent = "holds" in fields;
  const holds = holdsPresent ? decodeHoldsField(fields["holds"], bindings) : {};
  return { bindings, holds, holdsPresent };
}

/**
 * The persisted lease-to-slot binding. It lives under the workspaces root so a backend restart
 * can still resolve removal and GC for a retained workspace, and so two leases can never bind the
 * same slot.
 */
export class WorkspaceSlots {
  private readonly root: string;
  private readonly slots: readonly SlotSpec[];
  private readonly directory: string;
  private readonly path: string;
  private readonly internals: WorkspaceSlotInternals;
  private queue: Promise<unknown> = Promise.resolve();
  /** Slots whose stage last failed to clear, tried only once no other slot is free. */
  private readonly uncleared = new Set<string>();

  constructor(
    root: string,
    slots: readonly (string | WorkspaceSlotConfig)[],
    internals: WorkspaceSlotInternals = {},
  ) {
    this.root = root;
    this.slots = parseWorkspaceSlots(slots);
    this.directory = `${root}/${BINDINGS_ROOT}`;
    this.path = `${this.directory}/${BINDINGS_FILE}`;
    this.internals = internals;
  }

  /** Runs one binding mutation at a time so allocation cannot hand out the same slot twice. */
  private exclusive<T>(run: () => Promise<T>): Promise<T> {
    const next = this.queue.then(run, run);
    this.queue = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  private async readRaw(): Promise<SlotRecord & { readonly holdsPresent: boolean }> {
    try {
      const contents = await confinedIO<Promise<Uint8Array>, []>(this.root, this.path, readFile);
      if (contents.byteLength > BINDINGS_MAX_BYTES)
        throw new Error("Workspace slot binding record is too large");
      return decodeRecord(new TextDecoder().decode(contents));
    } catch (error) {
      if (isMissing(error)) return { bindings: {}, holds: {}, holdsPresent: true };
      throw error;
    }
  }

  /**
   * The record, with a legacy one — written before holds existed — migrated on read: any
   * binding whose lease has a tree parked under quarantine becomes a hold on that lease's
   * slot, so the lease is free to bind a different slot and the held slot stays excluded.
   * An unreadable quarantine state keeps the record as it stands, the fail-closed direction:
   * a bound slot is never handed out. A migration that cannot run leaves the record in its
   * legacy shape, so the next read retries it: only a migration that actually ran writes
   * the holds field.
   */
  private async read(): Promise<DecodedRecord> {
    const record = await this.readRaw();
    if (record.holdsPresent || this.internals.quarantined === undefined) return record;
    const moved: [string, string][] = [];
    for (const [leaseId, slot] of Object.entries(record.bindings)) {
      try {
        if (await this.internals.quarantined(leaseId)) moved.push([slot, leaseId]);
      } catch {
        return record;
      }
    }
    if (moved.length === 0) return record;
    const heldLeases = new Set(moved.map(([, leaseId]) => leaseId));
    const bindings: Record<string, string> = {};
    for (const [leaseId, slot] of Object.entries(record.bindings))
      if (!heldLeases.has(leaseId)) bindings[leaseId] = slot;
    const holds = { ...record.holds };
    for (const [slot, leaseId] of moved) holds[slot] = leaseId;
    const migrated: DecodedRecord = { bindings, holds, holdsPresent: true };
    await this.write(migrated);
    return migrated;
  }

  private async write(record: DecodedRecord): Promise<void> {
    // A record that never migrated keeps its legacy shape — no holds field — so a
    // later read still runs the migration; only a migration that ran writes holds.
    const contents = `${JSON.stringify(
      record.holdsPresent
        ? { bindings: record.bindings, holds: record.holds }
        : { bindings: record.bindings },
    )}\n`;
    let needsRootSync = false;
    try {
      await confinedIO<Promise<Stats>, []>(this.root, this.path, lstat);
    } catch (error) {
      if (isMissing(error)) needsRootSync = true;
      else throw error;
    }
    await confinedIO(this.root, this.directory, mkdir, { recursive: true, mode: 0o700 });
    if (needsRootSync) {
      // The .cell-slots entry inside the root must reach the disk before the first
      // committed record inside it. The test is the absent record, not the freshly
      // created directory: if the sync fails or the process crashes after the mkdir,
      // the next writer still finds no committed record and retries the sync. The
      // failure propagates before the commit, so it cannot misreport a committed
      // record, and skipping the fsync silently would leave the entry undurable.
      await this.syncRoot();
    }
    // A unique suffix keeps a crash leftover from ever colliding with a later writer's
    // temporary record; the stale sweep removes leftovers older than the committed record.
    const temporary = `${this.directory}/${BINDINGS_FILE}.${randomUUID()}`;
    if (!confinedPath(this.path, this.root)) throw new Error("Invalid workspace slot binding path");
    try {
      // The replacement is fsynced before the rename makes it visible, so a crash leaves
      // either the previous record or the replacement fully on disk — after a binding
      // transfer, exactly one of the donor or the adopter owns the slot.
      const replacement = await confinedIO<Promise<FileHandle>, [string, number]>(
        this.root,
        temporary,
        open,
        "wx",
        0o600,
      );
      try {
        await replacement.writeFile(contents);
        await replacement.sync();
      } finally {
        await replacement.close();
      }
      await this.internals.beforeCommitRename?.();
      await confinedIO(this.root, temporary, rename, this.path);
    } catch (error) {
      // A leftover temporary record is never read: only the final name is.
      await rm(temporary, { force: true }).catch(() => undefined);
      throw error;
    }
    // The directory fsync is best effort: the rename has already succeeded, and failing the
    // write on a filesystem that refuses a directory sync would misreport a committed record.
    await this.syncDirectory(this.directory).catch(() => undefined);
  }

  private async syncDirectory(directory: string): Promise<void> {
    const handle = await confinedIO<Promise<FileHandle>, [string]>(this.root, directory, open, "r");
    try {
      await handle.sync();
    } finally {
      await handle.close();
    }
  }

  /**
   * Syncs the real directory the configured root resolves to: a provisioned root may sit
   * behind a symlink, and resolving it first keeps that supported layout synced instead of
   * refused. The real root is the confinement boundary, not a child of itself, so the open
   * is confined as a leaf of its own parent. O_RDONLY and O_DIRECTORY keep the open
   * read-only and refuse anything that is not a real directory.
   */
  private async syncRoot(): Promise<void> {
    const resolved = await realPath(this.root);
    const handle = await confinedIO<Promise<FileHandle>, [number]>(
      dirname(resolved),
      resolved,
      open,
      constants.O_RDONLY | constants.O_DIRECTORY,
    );
    try {
      await handle.sync();
    } finally {
      await handle.close();
    }
  }

  private layout(slot: string): WorkspaceSlotBinding {
    return {
      slot,
      workspace: `${this.root}/${slot}/${SLOT_LEAF}`,
      stage: `${this.root}/${slot}/.stage`,
    };
  }

  /** True when provisioning created the slot directory. A missing or non-directory slot is not provisioned. */
  private async provisioned(slot: string): Promise<boolean> {
    try {
      const info = await confinedIO<Promise<Stats>, []>(this.root, `${this.root}/${slot}`, stat);
      return info.isDirectory();
    } catch (error) {
      if (isMissing(error)) return false;
      throw error;
    }
  }

  /**
   * Removes temporary records older than the committed record, and only those: a record
   * committed after a temporary record was opened proves that temporary record is a crash
   * leftover. Without a committed record nothing is provably stale, so nothing is removed.
   */
  private async sweepStaleRecords(): Promise<void> {
    let names: string[];
    try {
      names = await confinedIO<Promise<string[]>, []>(this.root, this.directory, readdir);
    } catch (error) {
      if (isMissing(error)) return;
      throw error;
    }
    let committed: number;
    try {
      committed = (await confinedIO<Promise<Stats>, []>(this.root, this.path, lstat)).mtimeMs;
    } catch (error) {
      if (isMissing(error)) return;
      throw error;
    }
    for (const name of names) {
      if (TEMPORARY_RECORD.test(name)) await this.sweepStaleRecord(name, committed);
    }
  }

  /** Removes one temporary record older than the committed record; anything else stays. */
  private async sweepStaleRecord(name: string, committed: number): Promise<void> {
    const temporary = `${this.directory}/${name}`;
    try {
      const info = await confinedIO<Promise<Stats>, []>(this.root, temporary, lstat);
      if (info.isSymbolicLink() || !info.isFile() || info.mtimeMs >= committed) return;
      await confinedIO(this.root, temporary, rm, { force: true });
    } catch {
      // A leftover this pass cannot stat or remove stays for the next pass.
    }
  }

  /** True when a path exists under the slot root. A leftover workspace directory blocks reuse. */
  private async workspaceExists(workspace: string): Promise<boolean> {
    try {
      await confinedIO<Promise<Stats>, []>(this.root, workspace, stat);
      return true;
    } catch (error) {
      if (isMissing(error)) return false;
      throw error;
    }
  }

  /**
   * A slot is free when no lease holds its binding, no quarantine hold parks a tree in it,
   * provisioning created its directory, and no workspace directory exists in it yet. An
   * unprovisioned slot is never free: binding to it could not enforce the slot's project quota.
   * A leftover workspace directory — even an empty one — is residue from a lease that never
   * finished, not a free slot: the next lease would inherit a directory it did not create, and
   * the exclusive workspace mkdir could not recreate it.
   */
  private async *free(record: SlotRecord): AsyncGenerator<string> {
    const held = new Set([...Object.values(record.bindings), ...Object.keys(record.holds)]);
    const names = this.slots.map(({ name }) => name).filter((slot) => !held.has(slot));
    const ordered = [
      ...names.filter((slot) => !this.uncleared.has(slot)),
      ...names.filter((slot) => this.uncleared.has(slot)),
    ];
    for (const slot of ordered) {
      if (!(await this.provisioned(slot))) continue;
      if (await this.workspaceExists(this.layout(slot).workspace)) continue;
      yield slot;
    }
  }

  /** The first free slot whose stage is proven empty; one that is not leaves the others usable. */
  private async claimFree(record: SlotRecord, leaseId: string): Promise<WorkspaceSlotBinding> {
    let failure: Error | undefined;
    for await (const slot of this.free(record)) {
      const layout = this.layout(slot);
      try {
        await this.freshStage(layout, leaseId);
        return layout;
      } catch (error) {
        failure = error instanceof Error ? error : new Error(String(error));
        console.error(`Workspace slot ${slot} skipped: ${failure.message}`);
      }
    }
    throw failure ?? new Error("workspace slot pool is exhausted");
  }

  private async claimRequested(
    record: SlotRecord,
    leaseId: string,
    slot: string,
  ): Promise<WorkspaceSlotBinding> {
    if (Object.values(record.bindings).includes(slot))
      throw new Error("workspace slot is already bound to another lease");
    if (record.holds[slot] !== undefined)
      throw new Error("workspace slot is held by a quarantined tree");
    if (!(await this.provisioned(slot))) throw new Error("workspace slot is not provisioned");
    const layout = this.layout(slot);
    // An explicitly requested slot is held to the same rule free() applies: a leftover
    // workspace directory is residue from a lease that never finished, not a free slot.
    if (await this.workspaceExists(layout.workspace)) throw new Error("workspace slot is not free");
    await this.freshStage(layout, leaseId);
    return layout;
  }

  /** True when `slot` names an entry of the configured pool. */
  owns(slot: string): boolean {
    return this.slots.some((spec) => spec.name === slot);
  }

  /**
   * Binds a lease to a provisioned slot directory. The slot directory must already exist:
   * provisioning assigns the project ID and its hard limits before any lease binds. The backend
   * creates only the slot's staging directory; the workspace directory itself stays uncreated so
   * the caller can create it exclusively. Binding an already-bound lease returns the same slot, so
   * provisioning is idempotent — with one exception, the window a failed hold write leaves:
   * while the lease's tree is parked under quarantine and no hold is recorded for it yet, the
   * stale binding is converted into the hold and a fresh slot is allocated instead. A lease whose
   * hold is already recorded keeps its live binding — the hold, not the binding, fences the
   * quarantined slot — so a repeated create over an existing workspace refuses on the exclusive
   * mkdir instead of converting the live binding into a second hold and stranding its tree.
   * An explicit `slot` must be free, provisioned and unheld, which keeps the binding aligned with
   * the admitted slot. A slot under a quarantine hold is never free and never allocated — not
   * even to the lease that holds it — until the hold is released.
   *
   * `created` reports whether this call wrote the binding: a caller that must not disturb a
   * pre-existing binding — a workspace mkdir failure that would otherwise forget it — can tell
   * the two apart instead of racing a separate read against this allocation.
   */
  async allocate(
    leaseId: string,
    slot?: string,
  ): Promise<{ readonly binding: WorkspaceSlotBinding; readonly created: boolean }> {
    if (!isSafeId(leaseId)) throw new Error("invalid lease id");
    if (slot !== undefined && !this.owns(slot))
      throw new Error("workspace slot is not in the configured pool");
    return await this.exclusive(
      async (): Promise<{
        readonly binding: WorkspaceSlotBinding;
        readonly created: boolean;
      }> => {
        await this.sweepStaleRecords();
        let record = await this.read();
        const existing = record.bindings[leaseId];
        if (existing !== undefined) {
          // The binding converts into a hold only while the lease's tree is parked under
          // quarantine and no hold is recorded for it yet — the window a failed hold write
          // leaves behind, matching the narrowed forget and reclaim guards. A recorded hold
          // already fences the quarantined slot on its own, so the live binding stands and
          // the call returns it: converting it too would strand the tree it points at once
          // the purge releases every hold. A stale hold for this lease can still mask a
          // second failed hold write in a compound state; the node never quarantines one
          // lease twice, so that state is not reachable today.
          const alreadyHeld = Object.values(record.holds).includes(leaseId);
          if (!(await this.parkedUnderQuarantine(leaseId)) || alreadyHeld)
            return { binding: this.layout(existing), created: false };
          record = await this.holdStaleBinding(record, leaseId, existing);
        }
        const layout = await (slot === undefined
          ? this.claimFree(record, leaseId)
          : this.claimRequested(record, leaseId, slot));
        record.bindings[leaseId] = layout.slot;
        await this.write(record);
        return { binding: layout, created: true };
      },
    );
  }

  /**
   * Defense in depth against a failed hold write after a proven quarantine rename:
   * the record still binds this lease to the slot its parked tree charges. Completes
   * the hold conversion under the slots lock — the same write the quarantine path
   * attempts — so a fresh binding lands in a different slot. If the conversion write
   * fails this throws, and the node does not serve this lease from this slot.
   */
  private async holdStaleBinding(
    record: DecodedRecord,
    leaseId: string,
    slot: string,
  ): Promise<DecodedRecord> {
    const bindings: Record<string, string> = {};
    for (const [id, bound] of Object.entries(record.bindings))
      if (id !== leaseId) bindings[id] = bound;
    const converted: DecodedRecord = {
      bindings,
      holds: { ...record.holds, [slot]: leaseId },
      holdsPresent: true,
    };
    await this.write(converted);
    return converted;
  }

  /**
   * True when this lease's tree is parked under quarantine while its binding still
   * stands — the window a failed hold write leaves behind. Without the quarantine
   * seam there is nothing to probe, and the record's binding stands as written; the
   * removal and sweep guards keep that window closed on the backend's side.
   */
  private async parkedUnderQuarantine(leaseId: string): Promise<boolean> {
    if (this.internals.quarantined === undefined) return false;
    return await this.internals.quarantined(leaseId);
  }

  /**
   * Staging content a crashed lease left behind would count against the reused slot's project
   * quota, so every fresh binding starts from an empty staging directory. A released lease leaves
   * its stage empty, which needs no helper; a slot whose stage cannot be cleared is not bound.
   */
  private async freshStage(layout: WorkspaceSlotBinding, leaseId: string): Promise<void> {
    try {
      if (!(await this.removeEmptyStage(layout.stage)))
        await (this.internals.clearStage?.(dirname(layout.stage), leaseId) ??
          rm(layout.stage, { recursive: true, force: true }));
    } catch (error) {
      this.uncleared.add(layout.slot);
      throw new Error("workspace slot stage could not be cleared", { cause: error });
    }
    this.uncleared.delete(layout.slot);
    await this.makeStage(layout.stage);
  }

  /** False when something is left at the stage's name. */
  private async removeEmptyStage(stage: string): Promise<boolean> {
    try {
      await confinedIO<Promise<void>, []>(this.root, stage, rmdir);
      return true;
    } catch (error) {
      return isMissing(error);
    }
  }

  /** Creates the slot's staging directory. Provisioning owns the slot directory itself. */
  private async makeStage(stage: string): Promise<void> {
    try {
      await confinedIO(this.root, stage, mkdir, { mode: 0o700, recursive: false });
    } catch (error) {
      if (error instanceof Error && "code" in error && error.code === "EEXIST") return;
      if (isMissing(error)) throw new Error("workspace slot is not provisioned", { cause: error });
      throw error;
    }
  }

  /** The persisted binding for a lease, or undefined when the lease never used the slot pool. */
  async binding(leaseId: string): Promise<WorkspaceSlotBinding | undefined> {
    if (!isSafeId(leaseId)) throw new Error("invalid lease id");
    const slot = (await this.exclusive(async () => (await this.read()).bindings))[leaseId];
    return slot === undefined ? undefined : this.layout(slot);
  }

  /**
   * Moves a lease's binding into a quarantine hold in one atomic write: the lease is free to
   * bind a different slot, and the held slot — keyed by the slot, valued by the lease — is
   * excluded from allocation until the hold is released. A lease with no binding has nothing to
   * hold, so the call is a no-op: the quarantine rename that precedes it either parked the tree
   * (a binding exists) or was refused with the binding untouched.
   */
  async hold(leaseId: string): Promise<void> {
    if (!isSafeId(leaseId)) throw new Error("invalid lease id");
    await this.exclusive(async (): Promise<void> => {
      const record = await this.read();
      const slot = record.bindings[leaseId];
      if (slot === undefined) return;
      const bindings: Record<string, string> = {};
      for (const [id, bound] of Object.entries(record.bindings))
        if (id !== leaseId) bindings[id] = bound;
      await this.write({
        bindings,
        holds: { ...record.holds, [slot]: leaseId },
        holdsPresent: true,
      });
    });
  }

  /** The slot this lease holds under quarantine, or undefined when it holds none. */
  async heldSlot(leaseId: string): Promise<string | undefined> {
    if (!isSafeId(leaseId)) throw new Error("invalid lease id");
    return await this.exclusive(async (): Promise<string | undefined> => {
      const { holds } = await this.read();
      for (const [slot, holder] of Object.entries(holds)) if (holder === leaseId) return slot;
      return undefined;
    });
  }

  /**
   * Releases the hold this lease owns and no other's. Only a proven quarantine removal may
   * call this: until then the held slot's project still charges the parked tree.
   */
  async releaseHold(leaseId: string): Promise<void> {
    if (!isSafeId(leaseId)) throw new Error("invalid lease id");
    await this.exclusive(async (): Promise<void> => {
      const record = await this.read();
      const holds: Record<string, string> = {};
      let removed = false;
      for (const [slot, holder] of Object.entries(record.holds)) {
        if (holder === leaseId) {
          removed = true;
          continue;
        }
        holds[slot] = holder;
      }
      if (!removed) return;
      await this.write({ bindings: record.bindings, holds, holdsPresent: true });
    });
  }

  /**
   * In-place slot adoption: moves the donor's slot binding to the adopter lease in one atomic
   * write. The workspace tree stays where the donor's project already charges it, so adoption
   * never renames across a project-quota boundary the kernel would refuse. An adopter holding
   * a binding to another slot whose workspace directory is gone — a prior admission or a failed
   * attempt — is released in the same write, so a slot is never leaked. Refuses without changing
   * anything when the donor has no binding, the donor holds or carries a quarantined tree, the
   * bound slot's workspace directory is missing, or the adopter's previous slot still holds a
   * workspace directory: the first three have nothing safe to transfer, and the last would
   * strand the adopter's tree as residue no binding can ever locate again.
   */
  async transfer(donorId: string, adopterId: string): Promise<WorkspaceSlotBinding> {
    if (!isSafeId(donorId) || !isSafeId(adopterId)) throw new Error("invalid lease id");
    if (donorId === adopterId) throw new Error("a lease cannot adopt its own slot");
    return await this.exclusive(async (): Promise<WorkspaceSlotBinding> => {
      const record = await this.read();
      const slot = record.bindings[donorId];
      if (slot === undefined) throw new Error("donor lease has no workspace slot binding");
      if (record.holds[slot] !== undefined)
        throw new Error("donor workspace slot is held by a quarantined tree");
      if (Object.values(record.holds).includes(donorId))
        throw new Error("donor lease has a quarantined tree");
      const layout = this.layout(slot);
      if (!(await this.workspaceExists(layout.workspace)))
        throw new Error("donor workspace directory is missing");
      const previous = record.bindings[adopterId];
      if (previous !== undefined && (await this.workspaceExists(this.layout(previous).workspace)))
        throw new Error("adopter workspace directory is still in its previous slot");
      // The single write below is the whole transfer: the donor loses its binding, the adopter
      // releases any binding it held, and the adopter takes the donor's slot in its place. Holds
      // are a separate record and pass through untouched.
      const bindings: Record<string, string> = {};
      for (const [id, bound] of Object.entries(record.bindings)) {
        if (id !== donorId && id !== adopterId) bindings[id] = bound;
      }
      bindings[adopterId] = slot;
      await this.write({ bindings, holds: record.holds, holdsPresent: record.holdsPresent });
      return layout;
    });
  }

  /**
   * Proves a workspace path already confined by the caller is the lease's bound slot workspace.
   * Both sides are resolved, because a provisioned root may itself sit behind a symlink.
   */
  async matches(leaseId: string, workspace: string): Promise<boolean> {
    const binding = await this.binding(leaseId);
    if (binding === undefined) return false;
    try {
      return (
        workspace ===
        (await confinedIO<Promise<string>, []>(this.root, binding.workspace, realpath))
      );
    } catch {
      return false;
    }
  }

  /**
   * Drops the binding after a proven removal. The provisioned slot directory itself stays, and
   * a quarantine hold is never touched here: only the hold's own release ends it, because the
   * held slot's project still charges the parked tree.
   */
  async forget(leaseId: string): Promise<void> {
    if (!isSafeId(leaseId)) throw new Error("invalid lease id");
    await this.exclusive(async (): Promise<void> => {
      const record = await this.read();
      const bindings: Record<string, string> = {};
      for (const [id, slot] of Object.entries(record.bindings))
        if (id !== leaseId) bindings[id] = slot;
      await this.write({ bindings, holds: record.holds, holdsPresent: record.holdsPresent });
    });
  }

  /** Every slot resolved to its directory and project ID, for the storage-limit probe. */
  entries(): readonly WorkspaceSlotEntry[] {
    return this.slots.map((spec) => ({
      name: spec.name,
      directory: `${this.root}/${spec.name}`,
      project: spec.project,
    }));
  }
}
