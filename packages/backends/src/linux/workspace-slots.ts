import type { Stats } from "node:fs";

import {
  type FileHandle,
  mkdir,
  open,
  readFile,
  realpath,
  rename,
  rm,
  stat,
} from "node:fs/promises";

import type { WorkspaceSlotConfig, WorkspaceSlotEntry } from "./types.js";

import { confinedIO } from "./dependency-cache.js";
import { confinedPath, isSafeId } from "./validation.js";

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
let temporaryCount = 0;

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
  if (slots.length === 0) throw new Error("workspace slot pool must not be empty");
  const specs: SlotSpec[] = slots.map((slot) =>
    typeof slot === "string"
      ? { name: slot, project: undefined }
      : { name: slot.name, project: slot.project },
  );
  if (new Set(specs.map((spec) => spec.name)).size !== specs.length)
    throw new Error("duplicate workspace slot");
  if (!specs.every((spec) => validSlotName(spec.name)))
    throw new Error("invalid workspace slot name");
  for (const spec of specs)
    if (spec.project !== undefined && (!Number.isSafeInteger(spec.project) || spec.project <= 0))
      throw new Error("invalid workspace slot project id");
  const projects = specs.map((spec) => spec.project).filter((project) => project !== undefined);
  if (new Set(projects).size !== projects.length)
    throw new Error("duplicate workspace slot project");
  return specs;
}

function isMissing(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}

function decodeBindings(contents: string): Record<string, string> {
  const parsed: unknown = JSON.parse(contents);
  if (typeof parsed !== "object" || parsed === null || !("bindings" in parsed))
    throw new Error("Invalid workspace slot binding record");
  const { bindings } = parsed;
  if (typeof bindings !== "object" || bindings === null || Array.isArray(bindings))
    throw new Error("Invalid workspace slot binding record");
  const record: Record<string, string> = {};
  for (const [leaseId, slot] of Object.entries(bindings as Record<string, unknown>)) {
    if (!isSafeId(leaseId) || typeof slot !== "string" || !validSlotName(slot))
      throw new Error("Invalid workspace slot binding record");
    record[leaseId] = slot;
  }
  return record;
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
  private queue: Promise<unknown> = Promise.resolve();

  constructor(root: string, slots: readonly (string | WorkspaceSlotConfig)[]) {
    this.root = root;
    this.slots = parseWorkspaceSlots(slots);
    this.directory = `${root}/${BINDINGS_ROOT}`;
    this.path = `${this.directory}/${BINDINGS_FILE}`;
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

  private async read(): Promise<Record<string, string>> {
    try {
      const contents = await confinedIO<Promise<Uint8Array>, []>(this.root, this.path, readFile);
      if (contents.byteLength > BINDINGS_MAX_BYTES)
        throw new Error("Workspace slot binding record is too large");
      return decodeBindings(new TextDecoder().decode(contents));
    } catch (error) {
      if (isMissing(error)) return {};
      throw error;
    }
  }

  private async write(bindings: Record<string, string>): Promise<void> {
    const contents = `${JSON.stringify({ bindings })}\n`;
    await confinedIO(this.root, this.directory, mkdir, { recursive: true, mode: 0o700 });
    temporaryCount += 1;
    const temporary = `${this.directory}/${BINDINGS_FILE}.${String(temporaryCount)}`;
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
      await confinedIO(this.root, temporary, rename, this.path);
    } catch (error) {
      // A leftover temporary record is never read: only the final name is.
      await rm(temporary, { force: true }).catch(() => undefined);
      throw error;
    }
    // The directory fsync is best effort: the rename has already succeeded, and failing the
    // write on a filesystem that refuses a directory sync would misreport a committed record.
    await this.syncDirectory().catch(() => undefined);
  }

  private async syncDirectory(): Promise<void> {
    const directory = await confinedIO<Promise<FileHandle>, [string]>(
      this.root,
      this.directory,
      open,
      "r",
    );
    try {
      await directory.sync();
    } finally {
      await directory.close();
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
   * A slot is free when no lease holds its binding, provisioning created its directory, and no
   * workspace directory exists in it yet. An unprovisioned slot is never free: binding to it
   * could not enforce the slot's project quota. A leftover workspace directory — even an empty
   * one — is residue from a lease that never finished, not a free slot: the next lease would
   * inherit a directory it did not create, and the exclusive workspace mkdir could not recreate
   * it.
   */
  private async free(bindings: Record<string, string>): Promise<string | undefined> {
    const held = new Set(Object.values(bindings));
    for (const { name: slot } of this.slots) {
      if (held.has(slot)) continue;
      if (!(await this.provisioned(slot))) continue;
      if (await this.workspaceExists(this.layout(slot).workspace)) continue;
      return slot;
    }
    return undefined;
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
   * provisioning is idempotent. An explicit `slot` must be free and provisioned, which keeps the
   * binding aligned with the admitted slot.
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
        const bindings = await this.read();
        const existing = bindings[leaseId];
        if (existing !== undefined) return { binding: this.layout(existing), created: false };
        if (slot !== undefined && Object.values(bindings).includes(slot))
          throw new Error("workspace slot is already bound to another lease");
        const chosen: string | undefined = slot ?? (await this.free(bindings));
        if (chosen === undefined) throw new Error("workspace slot pool is exhausted");
        if (!(await this.provisioned(chosen))) throw new Error("workspace slot is not provisioned");
        const layout = this.layout(chosen);
        // An explicitly requested slot is held to the same rule free() applies: a leftover
        // workspace directory is residue from a lease that never finished, not a free slot.
        if (await this.workspaceExists(layout.workspace))
          throw new Error("workspace slot is not free");
        // Staging content a crashed lease left behind would count against the reused slot's
        // project quota, so every fresh binding starts from an empty staging directory.
        await rm(layout.stage, { recursive: true, force: true });
        await this.makeStage(layout.stage);
        bindings[leaseId] = chosen;
        await this.write(bindings);
        return { binding: layout, created: true };
      },
    );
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
    const slot = (await this.read())[leaseId];
    return slot === undefined ? undefined : this.layout(slot);
  }

  /**
   * In-place slot adoption: moves the donor's slot binding to the adopter lease in one atomic
   * write. The workspace tree stays where the donor's project already charges it, so adoption
   * never renames across a project-quota boundary the kernel would refuse. An adopter holding
   * a binding to another slot — a prior admission or a failed attempt — is released in the same
   * write, so a slot is never leaked. Refuses without changing anything when the donor has no
   * binding or the bound slot's workspace directory is missing: there is nothing to transfer,
   * and a fabricated tree would hand the adopter a workspace the store never created.
   */
  async transfer(donorId: string, adopterId: string): Promise<WorkspaceSlotBinding> {
    if (!isSafeId(donorId) || !isSafeId(adopterId)) throw new Error("invalid lease id");
    if (donorId === adopterId) throw new Error("a lease cannot adopt its own slot");
    return await this.exclusive(async (): Promise<WorkspaceSlotBinding> => {
      const bindings = await this.read();
      const slot = bindings[donorId];
      if (slot === undefined) throw new Error("donor lease has no workspace slot binding");
      const layout = this.layout(slot);
      if (!(await this.workspaceExists(layout.workspace)))
        throw new Error("donor workspace directory is missing");
      // The single write below is the whole transfer: the donor loses its binding, the adopter
      // releases any slot it held, and the adopter takes the donor's slot in its place.
      const next: Record<string, string> = {};
      for (const [id, bound] of Object.entries(bindings)) {
        if (id !== donorId && id !== adopterId) next[id] = bound;
      }
      next[adopterId] = slot;
      await this.write(next);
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

  /** Drops the binding after a proven removal. The provisioned slot directory itself stays. */
  async forget(leaseId: string): Promise<void> {
    if (!isSafeId(leaseId)) throw new Error("invalid lease id");
    await this.exclusive(async (): Promise<void> => {
      const bindings = await this.read();
      const remaining: Record<string, string> = {};
      for (const [id, slot] of Object.entries(bindings)) if (id !== leaseId) remaining[id] = slot;
      await this.write(remaining);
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
