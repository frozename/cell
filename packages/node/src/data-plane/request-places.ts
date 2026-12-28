import type { DataPlaneDependencies } from "./types.js";

import { shortHeaderBytes } from "./header-limits.js";

const defaultRequestsPerClient = 128;
const defaultRequestsPerLease = 8;
const defaultHeaderBytesPerClient = 128 * 1024 * 1024;

type Limits = Pick<
  DataPlaneDependencies,
  "maxRequestsPerClient" | "maxRequestsPerLease" | "headerBudgetPerClientBytes"
>;

type Usage = { requests: number; bytes: number };
type ClientUsage = Usage & { readonly leases: Map<string, Usage> };

// Kept per client, with no total across clients: what one client holds never refuses another.
const clients = new Map<string, ClientUsage>();

// A request that left its place may outlive its record, so another record under the key stays.
function forget<T extends Usage>(records: Map<string, T>, key: string, usage: T): void {
  if (usage.requests === 0 && usage.bytes === 0 && records.get(key) === usage) records.delete(key);
}

/**
 * One request's place among those its client and lease have open, and the header bytes held for
 * it. Release it once, when the request has ended.
 */
export class RequestPlace {
  private readonly clientId: string;
  private readonly client: ClientUsage;
  private readonly maxRequestsPerLease: number;
  private readonly headerBudget: number;
  private lease: { readonly id: string; readonly usage: Usage } | undefined;
  private occupied = 1;
  private bytes = 0;

  private constructor(clientId: string, client: ClientUsage, limits: Limits) {
    this.clientId = clientId;
    this.client = client;
    this.maxRequestsPerLease = limits.maxRequestsPerLease ?? defaultRequestsPerLease;
    this.headerBudget = limits.headerBudgetPerClientBytes ?? defaultHeaderBytesPerClient;
    client.requests++;
  }

  static open(clientId: string, limits: Limits): RequestPlace | undefined {
    const client = clients.get(clientId) ?? { requests: 0, bytes: 0, leases: new Map() };
    if (!(client.requests < (limits.maxRequestsPerClient ?? defaultRequestsPerClient)))
      return undefined;
    clients.set(clientId, client);
    return new RequestPlace(clientId, client, limits);
  }

  /** Counts the memory now allocated for the header line, in place of what was counted before. */
  holdHeader(allocated: number): boolean {
    // Short headers stay uncounted, so a client that holds its whole share with long ones can
    // still signal and probe. The request limits bound them.
    const bytes = allocated > shortHeaderBytes ? allocated : 0;
    if (!(this.client.bytes - this.bytes + bytes <= this.headerBudget)) return false;
    this.count(0, bytes - this.bytes);
    return true;
  }

  /** Counts the request against its lease too, which is known only once its token is verified. */
  bind(leaseId: string): boolean {
    const usage = this.client.leases.get(leaseId) ?? { requests: 0, bytes: 0 };
    // Half of the client's budget, so one lease cannot hold what the client's others need.
    if (
      !(usage.requests < this.maxRequestsPerLease) ||
      !(usage.bytes + this.bytes <= this.headerBudget / 2)
    )
      return false;
    usage.requests += this.occupied;
    usage.bytes += this.bytes;
    this.client.leases.set(leaseId, usage);
    this.lease = { id: leaseId, usage };
    return true;
  }

  /**
   * Gives the place up while the header stays counted. An operation with exclusive workspace
   * access is the only one of its lease, so a long command needs no place of its own.
   */
  leave(): void {
    this.count(-this.occupied, 0);
  }

  release(): void {
    this.count(-this.occupied, -this.bytes);
    if (this.lease !== undefined) forget(this.client.leases, this.lease.id, this.lease.usage);
    forget(clients, this.clientId, this.client);
  }

  private count(requests: number, bytes: number): void {
    this.occupied += requests;
    this.bytes += bytes;
    for (const usage of [this.client, this.lease?.usage]) {
      if (usage === undefined) continue;
      usage.requests += requests;
      usage.bytes += bytes;
    }
  }
}
