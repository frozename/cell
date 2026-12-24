import { type EventsRequest, type SandboxEvent, SandboxEventSchema } from "@cell/contract";

import type { ClientNode } from "./client-dependencies.js";

import { DeferError } from "./client-api.js";
import {
  errorReason,
  pinnedFetch,
  procedureUrl,
  record,
  responseData,
} from "./client-control-http.js";
import { type SseFrame, sseFrames } from "./client-sse.js";
import { decodeWireJson } from "./json.js";

export type EventStreamTiming = {
  readonly controlTimeoutMs: number;
  readonly maxEventBytes: number;
  readonly idleTimeoutMs: number;
  readonly reconnectAttempts: number;
  readonly reconnectDelayMs: number;
};

type Outcome = "return" | "dropped" | "aborted";
type Session = { lastId: string | undefined; failures: number };
type Connection = {
  readonly node: ClientNode;
  readonly timing: EventStreamTiming;
  readonly request: EventsRequest;
  readonly session: Session;
  readonly signal: AbortSignal | undefined;
};

function decoded(data: string | undefined): unknown {
  try {
    return decodeWireJson(data ?? "");
  } catch {
    throw new DeferError("transport");
  }
}

function requireConnected({ event, id, data }: SseFrame): void {
  if (event !== "connected" || id !== undefined || record(decoded(data)) === undefined) {
    throw new DeferError("transport");
  }
}

function sandboxEvent({ id, data }: SseFrame): SandboxEvent {
  const parsed = SandboxEventSchema.safeParse(decoded(data));
  if (id === undefined || !parsed.success || parsed.data.id !== id) {
    throw new DeferError("transport");
  }
  return parsed.data;
}

// The profile allows exactly these frames after `connected`; anything else is a protocol failure.
function step(frame: SseFrame): SandboxEvent | "ping" | "return" {
  switch (frame.event) {
    case undefined:
      return sandboxEvent(frame);
    case "ping":
    case "return":
      if (frame.id !== undefined || frame.data !== "") throw new DeferError("transport");
      return frame.event;
    case "serialized-error":
      throw new DeferError(frame.id === undefined ? errorReason(decoded(frame.data)) : "transport");
    default:
      throw new DeferError("transport");
  }
}

async function* bodyChunks(
  body: ReadableStream<Uint8Array>,
  idleTimeoutMs: number,
  drop: () => void,
): AsyncGenerator<Uint8Array, void, undefined> {
  const reader = body.getReader();
  try {
    for (;;) {
      const idle = setTimeout(drop, idleTimeoutMs);
      let chunk: Awaited<ReturnType<typeof reader.read>>;
      try {
        chunk = await reader.read();
      } finally {
        clearTimeout(idle);
      }
      if (chunk.done) return;
      yield chunk.value;
    }
  } finally {
    void reader.cancel().catch(() => undefined);
  }
}

async function open(connection: Connection, signal: AbortSignal): Promise<Response> {
  const { node, request, session } = connection;
  const response = await pinnedFetch(node, procedureUrl(node.endpoint, "sandbox.events", request), {
    method: "GET",
    headers: {
      Accept: "text/event-stream",
      // §3: on reconnect the header carries the cursor and takes precedence over the JSON input.
      ...(session.lastId === undefined ? {} : { "Last-Event-ID": session.lastId }),
    },
    signal,
  });
  const type = response.headers.get("content-type") ?? "";
  if (response.status !== 200 || !/^text\/event-stream\s*(?:;|$)/i.test(type)) {
    // A tRPC error envelope classifies itself; any other reply is a protocol failure.
    await responseData(response);
    throw new DeferError("transport");
  }
  return response;
}

async function* frames(
  connection: Connection,
  body: ReadableStream<Uint8Array>,
  drop: () => void,
): AsyncGenerator<SandboxEvent, Outcome, undefined> {
  const { timing, session } = connection;
  let opened = false;
  for await (const frame of sseFrames(
    bodyChunks(body, timing.idleTimeoutMs, drop),
    timing.maxEventBytes,
  )) {
    // Frames decoded from one chunk arrive without another read, so the abort is checked per frame.
    if (connection.signal?.aborted === true) return "aborted";
    if (!opened) {
      requireConnected(frame);
      opened = true;
      continue;
    }
    const next = step(frame);
    if (next === "return") return "return";
    session.failures = 0;
    if (next === "ping") continue;
    session.lastId = next.id;
    yield next;
  }
  return "dropped";
}

async function* connect(connection: Connection): AsyncGenerator<SandboxEvent, Outcome, undefined> {
  const local = new AbortController();
  const drop = (): void => {
    local.abort();
  };
  const signal =
    connection.signal === undefined
      ? local.signal
      : AbortSignal.any([local.signal, connection.signal]);
  const deadline = setTimeout(drop, connection.timing.controlTimeoutMs);
  try {
    const response = await open(connection, signal);
    clearTimeout(deadline);
    if (response.body === null) return "dropped";
    return yield* frames(connection, response.body, drop);
  } catch (error: unknown) {
    if (connection.signal?.aborted === true) return "aborted";
    if (error instanceof DeferError) throw error;
    return "dropped";
  } finally {
    clearTimeout(deadline);
    local.abort();
  }
}

function pause(ms: number, signal: AbortSignal | undefined): Promise<void> {
  return new Promise((resolve) => {
    const finish = (): void => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", finish);
      resolve();
    };
    const timer = setTimeout(finish, ms);
    signal?.addEventListener("abort", finish, { once: true });
  });
}

/**
 * Follow `sandbox.events`, reconnecting with `Last-Event-ID` after a dropped connection. Before
 * the first event is accepted the reconnect carries the caller's `lastEventId`; with no cursor at
 * all the node starts again at its current tail, so events written during that gap are missed. A
 * dropped connection is a network failure, an idle stream or an end without `return`; protocol
 * and authorization failures end the iteration with a DeferError and are never retried. Up to
 * `reconnectAttempts` consecutive reconnects are made; each data or ping frame resets the count.
 */
export async function* followEvents(
  node: ClientNode,
  timing: EventStreamTiming,
  request: EventsRequest,
  signal: AbortSignal | undefined,
): AsyncGenerator<SandboxEvent, void, undefined> {
  const connection: Connection = {
    node,
    timing,
    request,
    session: { lastId: undefined, failures: 0 },
    signal,
  };
  while (signal?.aborted !== true) {
    const outcome = yield* connect(connection);
    if (outcome !== "dropped") return;
    if (connection.session.failures >= timing.reconnectAttempts) throw new DeferError("transport");
    connection.session.failures++;
    await pause(timing.reconnectDelayMs, signal);
  }
}
