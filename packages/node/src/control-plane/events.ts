import { EventsRequestSchema, type SandboxEvent, SandboxEventSchema } from "@cell/contract";
import { WorkPacer } from "@cell/executor";

import type { LeaseEvent } from "../lease-schema.js";
import type { LeaseStore } from "../lease-store.js";
import type { ControlEvent, ControlEventsRequest, ControlPlane } from "./types.js";

import { PrunedEventCursor } from "../lease-store-reader.js";
import { badRequest, type ControlAuth, internalError, reply, tooManyRequests } from "./auth.js";

const maxTimeoutMs = 2_147_483_647;

type EventWake = { wait(signal: AbortSignal, ms: number): Promise<void>; wake: () => void };

export function createEventWake(): EventWake {
  const waiting = new Set<() => void>();
  function wait(signal: AbortSignal, ms: number): Promise<void> {
    if (signal.aborted) return Promise.resolve();
    return new Promise((resolve) => {
      const finish = (): void => {
        clearTimeout(timer);
        waiting.delete(finish);
        signal.removeEventListener("abort", finish);
        resolve();
      };
      const timer = setTimeout(finish, Math.min(ms, maxTimeoutMs));
      waiting.add(finish);
      signal.addEventListener("abort", finish, { once: true });
    });
  }

  return {
    wait,
    wake: (): void => {
      for (const finish of waiting) finish();
    },
  };
}

type EventSlots = {
  /** Returns the release function, or undefined when the client already holds `max` streams. */
  take(client: string, signal: AbortSignal, holdMs: number): (() => void) | undefined;
};

export function createEventSlots(max: number): EventSlots {
  const open = new Map<string, number>();
  return {
    take: (client, signal, holdMs): (() => void) | undefined => {
      const count = open.get(client) ?? 0;
      if (count >= max) return undefined;
      open.set(client, count + 1);
      let held = true;
      // A stream that is never pulled never reaches its own cleanup, so abort and the stream
      // deadline also give the slot back.
      const release = (): void => {
        if (!held) return;
        held = false;
        clearTimeout(timer);
        signal.removeEventListener("abort", release);
        const remaining = (open.get(client) ?? 1) - 1;
        if (remaining > 0) open.set(client, remaining);
        else open.delete(client);
      };
      const timer = setTimeout(release, Math.min(Math.max(holdMs, 0), maxTimeoutMs));
      timer.unref();
      signal.addEventListener("abort", release, { once: true });
      if (signal.aborted) release();
      return release;
    },
  };
}

function renderEvent(node: string, event: LeaseEvent): SandboxEvent | undefined {
  const header = { id: event.cursor, at: event.atS, node, client: event.client };
  switch (event.kind) {
    case "cleaned":
    case "retire":
      return undefined;
    case "refuse":
      return SandboxEventSchema.parse({ ...header, type: event.kind, reason: event.reason });
    case "acquire":
    case "renew":
      return SandboxEventSchema.parse({
        ...header,
        type: event.kind,
        leaseId: event.leaseId,
        expiresAt: event.expiresAtS,
      });
    case "expire":
    case "oom":
    case "preempt":
    case "reap":
    case "release":
      return SandboxEventSchema.parse({ ...header, type: event.kind, leaseId: event.leaseId });
  }
}

type EventOptions = {
  node: string;
  clock: () => number;
  pageSize: number;
  pollMs: number;
  maxStreamS?: number;
  slots: EventSlots;
  wake: EventWake;
  closed: AbortSignal;
};

type Stream = {
  client: string;
  after: number;
  resume: boolean;
  signal: AbortSignal;
  remainingMs: () => number;
  release: () => void;
};

async function nextPage(
  store: LeaseStore,
  options: EventOptions,
  stream: Stream,
  after: number,
  resume: boolean,
): Promise<LeaseEvent[]> {
  const page = store.readEvents(stream.client, after, options.pageSize, resume);
  if (page.length === 0) {
    await options.wake.wait(stream.signal, Math.min(options.pollMs, stream.remainingMs()));
  }
  return page;
}

async function* readStream(
  store: LeaseStore,
  options: EventOptions,
  stream: Stream,
): AsyncGenerator<ControlEvent, void, unknown> {
  const { signal, remainingMs, release } = stream;
  const live = (): boolean => !signal.aborted && remainingMs() > 0;
  let { after } = stream;
  const { resume } = stream;
  // A consumer that is always ready must not run a long replay in one turn of the event loop.
  const pacer = new WorkPacer(() => undefined);
  try {
    // §3.3: "Replay strictly after the supplied lastEventId, then continue with live events without a gap."
    // Both phases read the same durable sequence, so no live handoff needs a second queue.
    while (live()) {
      const page = await nextPage(store, options, stream, after, resume);
      for (const row of page) {
        if (!live()) return;
        after = row.id;
        const data = renderEvent(options.node, row);
        if (data !== undefined) yield { id: data.id, data };
        await pacer.spend(0);
      }
    }
  } catch (caught) {
    const { error } = caught instanceof PrunedEventCursor ? badRequest() : internalError();
    throw Object.assign(new Error(error.message), error);
  } finally {
    release();
  }
}

export function eventsHandler(
  auth: ControlAuth,
  store: LeaseStore,
  options: EventOptions,
): ControlPlane["events"] {
  return auth.client(
    "sandbox.events",
    EventsRequestSchema,
    ({ lastEventId }, claims, request: ControlEventsRequest) => {
      const resume = lastEventId !== undefined;
      const after = !resume ? store.eventTail() : store.resolveCursor(claims.client, lastEventId);
      if (after === undefined) return badRequest();
      const signal = AbortSignal.any([request.signal, options.closed]);
      // §3.2: "The handler must end the subscription with return no later than credential expiry."
      const max = options.maxStreamS === undefined ? Infinity : options.maxStreamS * 1000;
      const now = performance.now();
      const deadline = now + Math.min(max, (claims.exp - options.clock()) * 1000);
      const remainingMs = (): number =>
        Math.min(deadline - performance.now(), (claims.exp - options.clock()) * 1000);
      const release = options.slots.take(claims.client, signal, remainingMs());
      if (release === undefined) return tooManyRequests();
      return reply(
        readStream(store, options, {
          client: claims.client,
          after,
          resume,
          signal,
          remainingMs,
          release,
        }),
      );
    },
  );
}
