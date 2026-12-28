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
import { decodeReplyJson } from "./json.js";

export type EventStreamTiming = {
  readonly controlTimeoutMs: number;
  readonly maxEventBytes: number;
  readonly idleTimeoutMs: number;
  readonly reconnectAttempts: number;
  readonly reconnectDelayMs: number;
};

type Outcome = "return" | "dropped" | "idle" | "aborted";
type Session = { lastId: string | undefined; failures: number };
// Per connection: whether `connected` arrived, and whether the idle timer is what ended it.
type Liveness = { opened: boolean; idled: boolean };

// A transport-class tRPC error: the node answered but asks to be tried again later.
class Transient extends Error {
  override readonly name = "Transient";
}

function classified(reason: DeferError["reason"]): Error {
  return reason === "transport" ? new Transient() : new DeferError(reason);
}
type Connection = {
  readonly node: ClientNode;
  readonly timing: EventStreamTiming;
  readonly request: EventsRequest;
  readonly session: Session;
  readonly signal: AbortSignal | undefined;
};

function decoded(data: string | undefined): unknown {
  try {
    return decodeReplyJson(data ?? "");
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
      if (frame.id !== undefined) throw new DeferError("transport");
      throw classified(errorReason(decoded(frame.data)));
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
    // A tRPC error envelope classifies itself, and a transport-class one is retried like a drop.
    // A successful result on a non-stream reply is a protocol failure.
    await responseData(response).catch((error: unknown) => {
      throw error instanceof DeferError ? classified(error.reason) : error;
    });
    throw new DeferError("transport");
  }
  return response;
}

async function* frames(
  connection: Connection,
  body: ReadableStream<Uint8Array>,
  liveness: Liveness,
  idle: () => void,
): AsyncGenerator<SandboxEvent, Outcome, undefined> {
  const { timing, session } = connection;
  for await (const frame of sseFrames(
    bodyChunks(body, timing.idleTimeoutMs, idle),
    timing.maxEventBytes,
  )) {
    // Frames decoded from one chunk arrive without another read, so the abort is checked per frame.
    if (connection.signal?.aborted === true) return "aborted";
    if (!liveness.opened) {
      requireConnected(frame);
      liveness.opened = true;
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
  const liveness: Liveness = { opened: false, idled: false };
  const idle = (): void => {
    liveness.idled = true;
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
    return yield* frames(connection, response.body, liveness, idle);
  } catch (error: unknown) {
    if (connection.signal?.aborted === true) return "aborted";
    if (error instanceof DeferError) throw error;
    // Silence on an established subscription is normal: `ping` is optional in the profile.
    return liveness.opened && liveness.idled ? "idle" : "dropped";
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
 * dropped connection is a network failure, an end without `return`, a stream silent before its
 * `connected` frame, or a transport-class tRPC error (an HTTP envelope or a `serialized-error`).
 * Up to `reconnectAttempts` consecutive reconnects are made after drops; each data or ping frame
 * resets the count. An established stream that stays silent for `idleTimeoutMs` is reconnected
 * without counting against the limit. Protocol, authorization and contract failures end the
 * iteration with a DeferError and are never retried.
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
    if (outcome === "idle") {
      connection.session.failures = 0;
    } else {
      if (outcome !== "dropped") return;
      if (connection.session.failures >= timing.reconnectAttempts) {
        throw new DeferError("transport");
      }
      connection.session.failures++;
    }
    await pause(timing.reconnectDelayMs, signal);
  }
}
