import {
  EventsRequestSchema,
  type Lease,
  type ListRequest,
  ListRequestSchema,
  ListResponseSchema,
  type SandboxEvent,
  type SandboxOffer,
} from "@cell/contract";

import type { ClientNode } from "./client-dependencies.js";

import { DeferError } from "./client-api.js";
import { followEvents } from "./client-control-events.js";
import {
  checked,
  classified,
  pinnedFetch,
  procedureUrl,
  responseData,
} from "./client-control-http.js";
import { maxLineBytes } from "./client-stream.js";
import { ContractMismatchError } from "./version.js";
import { parseOffer } from "./wire.js";

export type ControlClientOptions = {
  /** Deadline for a query and for establishing each event stream, in milliseconds (default 30000). */
  readonly controlTimeoutMs?: number;
  /** Largest SSE frame accepted, in bytes (default 65536, at most 16777216). */
  readonly maxEventBytes?: number;
  /** An event stream silent for this long is dropped and resumed, in milliseconds (default 120000). */
  readonly idleTimeoutMs?: number;
  /**
   * Consecutive reconnects after a dropped event stream before failing (default 3, 0 disables).
   * Reconnecting an established stream that went idle does not count.
   */
  readonly reconnectAttempts?: number;
  /** Wait before each reconnect, in milliseconds (default 1000). */
  readonly reconnectDelayMs?: number;
};

export type ControlEventsOptions = {
  /**
   * Resume strictly after this event ID. Without one the stream starts at the node's tail, and a
   * drop before the first event restarts there, missing events written while it was down.
   */
  readonly lastEventId?: string;
  /** Aborting ends the iteration without an error and without reconnecting. */
  readonly signal?: AbortSignal;
};

export interface ControlClient {
  offer(): Promise<SandboxOffer>;
  list(request?: ListRequest): Promise<Lease[]>;
  /** Iterate validated events until the node ends the subscription with `return`. */
  events(options?: ControlEventsOptions): AsyncIterable<SandboxEvent>;
}

function timing(options: ControlClientOptions): Required<ControlClientOptions> {
  const values = {
    controlTimeoutMs: options.controlTimeoutMs ?? 30000,
    maxEventBytes: options.maxEventBytes ?? 65536,
    idleTimeoutMs: options.idleTimeoutMs ?? 120000,
    reconnectAttempts: options.reconnectAttempts ?? 3,
    reconnectDelayMs: options.reconnectDelayMs ?? 1000,
  };
  for (const [name, value] of Object.entries(values)) {
    const floor = name === "reconnectAttempts" || name === "reconnectDelayMs" ? 0 : 1;
    if (!Number.isInteger(value) || value < floor || value > 2147483647) {
      throw new TypeError(`${name} must be an integer from ${String(floor)} to 2147483647`);
    }
  }
  if (values.maxEventBytes > maxLineBytes) {
    throw new TypeError(`maxEventBytes must be at most ${String(maxLineBytes)}`);
  }
  return values;
}

async function query<T>(
  node: ClientNode,
  procedure: "sandbox.offer" | "sandbox.list",
  request: unknown,
  parse: (data: unknown) => T,
  timeoutMs: number,
): Promise<T> {
  return await classified(async () => {
    const reply = await pinnedFetch(node, procedureUrl(node.endpoint, procedure, request), {
      method: "GET",
      headers: { Accept: "application/json" },
      signal: AbortSignal.timeout(timeoutMs),
    });
    return parse(await responseData(reply));
  });
}

function offerData(data: unknown): SandboxOffer {
  try {
    return parseOffer(JSON.stringify(data));
  } catch (error: unknown) {
    if (error instanceof ContractMismatchError) throw new DeferError("ContractMismatch");
    throw error;
  }
}

/**
 * A control-plane client for one node's `sandbox.offer`, `sandbox.list` and `sandbox.events`
 * procedures, using the same pinned HTTPS transport as the run client. Every reply is validated
 * against the contract schemas; failures reject with a DeferError carrying the mapped reason.
 */
export function createControlClient(
  node: ClientNode,
  options: ControlClientOptions = {},
): ControlClient {
  const target = { ...node };
  const settings = timing(options);
  return {
    async offer(): Promise<SandboxOffer> {
      return await query(target, "sandbox.offer", {}, offerData, settings.controlTimeoutMs);
    },
    async list(request: ListRequest = {}): Promise<Lease[]> {
      checked(ListRequestSchema, request);
      return await query(
        target,
        "sandbox.list",
        request,
        (data) => ListResponseSchema.parse(data),
        settings.controlTimeoutMs,
      );
    },
    events({ lastEventId, signal }: ControlEventsOptions = {}): AsyncIterable<SandboxEvent> {
      const request = lastEventId === undefined ? {} : { lastEventId };
      return {
        [Symbol.asyncIterator](): AsyncIterator<SandboxEvent> {
          checked(EventsRequestSchema, request);
          return followEvents(target, settings, request, signal);
        },
      };
    },
  };
}
