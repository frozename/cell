import type { ManifestEntry } from "@cell/contract";

import { KeyedMap } from "@cell/contract/untrusted";

import type {
  ContentBlob,
  ContentPin,
  ContentPlacements,
  FileEntry,
  WorkspaceContentStore,
} from "./content.js";
import type { ArchiveEntry, ContentSource, SuppliedContent } from "./sync-types.js";

import { blobsOf } from "./content.js";
import { paxTime } from "./parent-times.js";
import { entriesByPath } from "./plan.js";
import { SyncCapacity, SyncLeaseInvalid } from "./sync-errors.js";
import { WorkPacer } from "./work-pacer.js";

/**
 * The memory reserved for the bytes one apply reads from the store. It is taken whole before the
 * first byte is read and given back once the apply has ended and nothing reads the bytes any more:
 * an ended lease stops waiting for a read or an install, and neither stops at that moment.
 */
export class SuppliedHold {
  private readonly free: () => void;
  private users = 0;
  private released = false;

  /** Reserves `bytes`, or refuses at once: an apply never waits for what another one holds. */
  constructor(store: WorkspaceContentStore | undefined, bytes: number) {
    const free =
      bytes === 0 || store?.reserve === undefined ? (): void => undefined : store.reserve(bytes);
    if (free === undefined) throw new SyncCapacity();
    this.free = free;
  }

  /** Keeps the reservation until `use` settles, even when that is after its release. */
  until(use: Promise<unknown> | undefined): void {
    if (use === undefined) return;
    this.users += 1;
    const ended = (): void => {
      this.users -= 1;
      this.settle();
    };
    use.then(ended, ended);
  }

  release(): void {
    this.released = true;
    this.settle();
  }

  private settle(): void {
    if (this.released && this.users === 0) this.free();
  }
}

/** The store files offered to an applier for one apply, and how it said it placed them. */
export interface ContentOffer {
  /**
   * What the applier is passed after its other arguments: nothing when the store offers no file,
   * so that it is then called exactly as it was before there were offers.
   */
  readonly passed: readonly SuppliedContent[];
  /**
   * How the offered files were placed; undefined when none was offered. A file counts as shared
   * only if the applier reported it, and never more files than were offered.
   */
  placements(): ContentPlacements | undefined;
}

function offerSources(sources: ReadonlyMap<string, ContentSource>): ContentOffer {
  if (sources.size === 0) return { passed: [], placements: () => undefined };
  let reported = 0;
  const content: SuppliedContent = {
    sources,
    placed(reflinked): void {
      reported = reflinked;
    },
  };
  return {
    passed: [content],
    placements(): ContentPlacements {
      const reflink =
        Number.isSafeInteger(reported) && reported > 0 ? Math.min(reported, sources.size) : 0;
      return { reflink, copy: sources.size - reflink };
    },
  };
}

/** The supplied files of one apply: their entries, and the offer of the store files for them. */
export interface SuppliedFiles {
  readonly entries: ArchiveEntry[];
  readonly offer: ContentOffer;
}

export const NOTHING_SUPPLIED: SuppliedFiles = { entries: [], offer: offerSources(new KeyedMap()) };

// The lookup is only a saving: the verified bytes are already in hand, so a store that cannot name
// its file costs that entry its clone and nothing else.
function sourceOf(pin: Pick<ContentPin, "source">, sha256: string): string | undefined {
  try {
    return pin.source?.(sha256);
  } catch {
    return undefined;
  }
}

/**
 * Archive entries for the supplied files, read from the plan's pinned blobs, and the store's own
 * file for each blob it offers. Every entry carries its verified bytes whether or not a file is
 * offered, so an applier that does not clone installs exactly what it would without the offer.
 * Each digest is read once and its bytes are shared by every path that names it, so what is held
 * is what was reserved for the plan. An aborted signal ends the reading before the next digest.
 */
export async function suppliedFiles(
  supplied: readonly FileEntry[],
  pin: Pick<ContentPin, "read" | "source"> | undefined,
  signal: AbortSignal,
): Promise<SuppliedFiles> {
  if (pin === undefined) return NOTHING_SUPPLIED;
  const entries: ArchiveEntry[] = [];
  const sources = new KeyedMap<string, ContentSource>();
  const blobs = new KeyedMap<
    string,
    { readonly data: Uint8Array; readonly file: string | undefined }
  >();
  const pacer = new WorkPacer(() => {
    if (signal.aborted) throw new SyncLeaseInvalid();
  });
  for (const { path, size, mtime, mode, sha256 } of supplied) {
    if (signal.aborted) throw new SyncLeaseInvalid();
    let blob = blobs.get(sha256);
    if (blob === undefined) {
      const data = await pin.read(sha256);
      blob = { data, file: sourceOf(pin, sha256) };
      blobs.set(sha256, blob);
    }
    const { data, file } = blob;
    entries.push({ path, type: "file", size, mtime: paxTime(mtime), mode, data, sparse: false });
    if (typeof file === "string") sources.set(path, { file, sha256 });
    await pacer.spend(0);
  }
  return { entries, offer: offerSources(sources) };
}

async function retainPublished(
  store: WorkspaceContentStore,
  manifest: readonly ManifestEntry[],
  pacer: WorkPacer,
): Promise<void> {
  try {
    await store.retain(await blobsOf(manifest, pacer));
  } catch {
    return;
  }
}

function reportPlaced(store: WorkspaceContentStore, offer: ContentOffer): void {
  const placements = offer.placements();
  if (placements === undefined) return;
  try {
    store.placed?.(placements);
  } catch {
    return;
  }
}

/**
 * Tells the store what a published snapshot references and how the files it offered were placed.
 * The store is a transfer saving and the counts are for the operator: a failure of either must not
 * undo the published snapshot. Runs in the busy window before the plan's pin is released, so the
 * blobs the store supplied pass from the pin to the workspace holder with no moment in which
 * nothing holds them. Placements are told only here, once the snapshot is published: a batch that
 * failed placed nothing that stays.
 */
export async function recordPublished(
  store: WorkspaceContentStore | undefined,
  manifest: readonly ManifestEntry[],
  offer: ContentOffer,
  pacer: WorkPacer,
): Promise<void> {
  if (store === undefined) return;
  await retainPublished(store, manifest, pacer);
  reportPlaced(store, offer);
}

/**
 * Stores the uploaded files of a published apply. Hashing and writing a large upload runs after
 * the busy window, so it holds off no plan. The ingest holds its blobs until the published
 * manifest's set is retained again with them; when a newer apply or an invalidation has meanwhile
 * taken over the retained set, so that `current` is false, they are left collectable instead.
 */
export async function recordUploads(
  store: WorkspaceContentStore | undefined,
  manifest: readonly ManifestEntry[],
  entries: readonly ArchiveEntry[],
  current: () => boolean,
  pacer: WorkPacer,
): Promise<void> {
  if (store === undefined || entries.length === 0) return;
  try {
    const planned = await entriesByPath(manifest, pacer);
    const uploaded = new KeyedMap<string, ContentBlob & { readonly data: Uint8Array }>();
    for (const { path, size, data } of entries) {
      const entry = planned.get(path);
      if (entry?.type === "file" && size > 0)
        uploaded.set(entry.sha256, { sha256: entry.sha256, size, data });
      await pacer.spend(0);
    }
    if (uploaded.size === 0) return;
    const hold = await store.ingest([...uploaded.values()]);
    try {
      const blobs = await blobsOf(manifest, pacer);
      if (current()) await store.retain(blobs);
    } finally {
      await hold.release();
    }
  } catch {
    return;
  }
}
