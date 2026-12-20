import type { AdmissionPriority } from "./admission-catalogue.js";

type Entry = { priority: AdmissionPriority; client: string };
type ClientCounts = { total: number; byPriority: number[] };

/** Queued acquires with counts kept per client and priority so queries never scan the queue. */
export class PendingBook<T extends Entry> {
  private readonly entries = new Set<T>();
  private readonly clients = new Map<string, ClientCounts>();

  get size(): number {
    return this.entries.size;
  }

  has(entry: T): boolean {
    return this.entries.has(entry);
  }

  clientSize(client: string): number {
    return this.clients.get(client)?.total ?? 0;
  }

  values(): IterableIterator<T> {
    return this.entries.values();
  }

  add(entry: T): void {
    if (this.entries.has(entry)) return;
    this.entries.add(entry);
    const counts = this.clients.get(entry.client) ?? { total: 0, byPriority: [0, 0, 0, 0] };
    counts.total++;
    counts.byPriority[entry.priority] = (counts.byPriority[entry.priority] ?? 0) + 1;
    this.clients.set(entry.client, counts);
  }

  delete(entry: T): void {
    if (!this.entries.delete(entry)) return;
    const counts = this.clients.get(entry.client);
    if (counts === undefined) return;
    counts.total--;
    counts.byPriority[entry.priority] = (counts.byPriority[entry.priority] ?? 1) - 1;
    if (counts.total === 0) this.clients.delete(entry.client);
  }

  /** True when a client accepted by `eligible` has a queued entry above `priority`. */
  anyAbove(priority: AdmissionPriority, eligible: (client: string) => boolean): boolean {
    for (const [client, entry] of this.clients) {
      if (entry.byPriority.some((n, level) => level > priority && n > 0) && eligible(client)) {
        return true;
      }
    }
    return false;
  }
}
