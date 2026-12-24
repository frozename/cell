import type { SandboxEvent } from "@cell/contract";

import { expect, test } from "bun:test";

import { type ClientNode, type ControlEventsOptions, createControlClient } from "../src/index.js";
import { failureOf } from "./concrete-fixtures.js";
import {
  connected,
  ended,
  frame,
  type Handler,
  sse,
  trpcError,
  withControlServer,
} from "./control-https.js";

function released(id: string): SandboxEvent {
  return {
    id,
    at: 100,
    node: "sample-node",
    client: "sample-client",
    type: "release",
    leaseId: "lease",
  };
}

function message(event: SandboxEvent): string {
  return frame({ id: event.id, data: JSON.stringify(event) });
}

const fast = { reconnectDelayMs: 1 } as const;

async function collect(
  node: ClientNode,
  options: Parameters<typeof createControlClient>[1] = fast,
  request: ControlEventsOptions = {},
): Promise<SandboxEvent[]> {
  const events: SandboxEvent[] = [];
  for await (const event of createControlClient(node, options).events(request)) events.push(event);
  return events;
}

async function eventsWith(
  handler: Handler,
  run: (
    node: ClientNode,
    seen: Parameters<Parameters<typeof withControlServer>[1]>[1],
  ) => Promise<void>,
): Promise<void> {
  await withControlServer(handler, run);
}

// Kills: establishing the subscription without GET, the event-stream Accept header or the JSON cursor input.
test("events yields each tracked data frame and ends on return", async () => {
  const [first, second] = [released("e1"), released("e2")];
  await eventsWith(
    () =>
      sse([connected, frame({ event: "ping", data: "" }), message(first), message(second), ended]),
    async (node, seen) => {
      expect(await collect(node, fast, { lastEventId: "e0" })).toEqual([first, second]);
      expect(seen).toEqual([
        {
          path: "/trpc/sandbox.events",
          input: '{"lastEventId":"e0"}',
          method: "GET",
          authorization: "Bearer fixture",
          accept: "text/event-stream",
          lastEventId: null,
        },
      ]);
    },
  );
});

// Kills: reconnecting without Last-Event-ID, with a stale cursor, or re-yielding an accepted event.
test("a dropped stream reconnects from the last accepted event without loss or duplication", async () => {
  const log = ["e1", "e2", "e3", "e4"].map(released);
  await eventsWith(
    (request, index) => {
      const after = request.headers.get("last-event-id");
      const start = after === null ? 0 : log.findIndex(({ id }) => id === after) + 1;
      // The first connection drops after two events without a return frame.
      const page = index === 0 ? log.slice(0, 2) : log.slice(start);
      return sse([connected, ...page.map(message), ...(index === 0 ? [] : [ended])]);
    },
    async (node, seen) => {
      expect(await collect(node)).toEqual(log);
      expect(seen.map(({ lastEventId, input }) => [lastEventId, input])).toEqual([
        [null, "{}"],
        ["e2", "{}"],
      ]);
    },
  );
});

// Kills: parsing only LF-terminated lines or losing state when a frame is split across chunks.
test("frames split byte by byte with CRLF and CR line endings decode identically", async () => {
  const event = released("e1");
  const text = (connected + message(event)).replaceAll("\n", "\r\n") + ended.replaceAll("\n", "\r");
  await eventsWith(
    () => sse([":comment\n", ...(text.match(/[\s\S]/g) ?? [])]),
    async (node) => {
      expect(await collect(node)).toEqual([event]);
    },
  );
});

// Kills: accepting a data frame whose SSE id differs from the event's id.
test("a data frame whose id differs from data.id is transport and is not retried", async () => {
  await eventsWith(
    () => sse([connected, frame({ id: "other", data: JSON.stringify(released("e1")) }), ended]),
    async (node, seen) => {
      expect(await failureOf(collect(node))).toMatchObject({
        name: "DeferError",
        reason: "transport",
      });
      expect(seen).toHaveLength(1);
    },
  );
});

// Kills: yielding an event that fails SandboxEventSchema.
test("a data frame failing the event schema is transport", async () => {
  await eventsWith(
    () =>
      sse([
        connected,
        frame({ id: "e1", data: JSON.stringify({ ...released("e1"), type: "bogus" }) }),
      ]),
    async (node) => {
      expect(await failureOf(collect(node))).toMatchObject({ reason: "transport" });
    },
  );
});

// Kills: counting only finished lines, or no lines, against maxEventBytes in a dispatched frame.
test("a complete frame larger than maxEventBytes is transport and is not retried", async () => {
  const padded = ": " + "x".repeat(4096) + "\n" + message(released("e1"));
  await eventsWith(
    () => sse([connected, padded, ended]),
    async (node, seen) => {
      expect(await failureOf(collect(node, { ...fast, maxEventBytes: 1024 }))).toMatchObject({
        reason: "transport",
      });
      expect(seen).toHaveLength(1);
    },
  );
});

// Kills: buffering an unterminated line without bound while the stream stays open.
test("an unterminated line larger than maxEventBytes fails without waiting for more bytes", async () => {
  const hold = new AbortController();
  try {
    await eventsWith(
      () => sse([connected, "data: " + "x".repeat(4096)], hold.signal),
      async (node, seen) => {
        const options = { ...fast, maxEventBytes: 1024, idleTimeoutMs: 300, reconnectAttempts: 1 };
        expect(await failureOf(collect(node, options))).toMatchObject({ reason: "transport" });
        expect(seen).toHaveLength(1);
      },
    );
  } finally {
    hold.abort();
  }
});

// Kills: accepting a stream that does not open with the connected frame, or an unknown event type.
test.each([
  [[message(released("e1")), ended]],
  [[connected, frame({ event: "restore-id", data: "" }), ended]],
  [[connected, "retry: 10\nbogus: field\n\n", ended]],
])("an out-of-profile frame sequence is transport (%#)", async (chunks) => {
  await eventsWith(
    () => sse(chunks),
    async (node) => {
      expect(await failureOf(collect(node))).toMatchObject({ reason: "transport" });
    },
  );
});

// Kills: treating a serialized-error frame as a normal end, or classifying it by its numeric code.
test.each([
  ["FORBIDDEN", "client_error"],
  ["NOT_FOUND", "ContractMismatch"],
])("a serialized-error with %s ends the stream as %s", async (code, reason) => {
  const error = JSON.stringify({ message: "fixture", code: -32603, data: { code } });
  await eventsWith(
    () => sse([connected, frame({ event: "serialized-error", data: error })]),
    async (node, seen) => {
      expect(await failureOf(collect(node))).toMatchObject({ reason });
      expect(seen).toHaveLength(1);
    },
  );
});

function transient(code: string): string {
  const error = JSON.stringify({ message: "fixture", code: -32603, data: { code } });
  return frame({ event: "serialized-error", data: error });
}

// Kills: ending the follow on a transport-class serialized-error instead of reconnecting.
test.each(["TOO_MANY_REQUESTS", "INTERNAL_SERVER_ERROR"])(
  "a serialized-error with %s reconnects from the last accepted event",
  async (code) => {
    const [first, second] = [released("e1"), released("e2")];
    await eventsWith(
      (_request, index) =>
        sse(
          index === 0
            ? [connected, message(first), transient(code)]
            : [connected, message(second), ended],
        ),
      async (node, seen) => {
        expect(await collect(node)).toEqual([first, second]);
        expect(seen.map(({ lastEventId }) => lastEventId)).toEqual([null, "e1"]);
      },
    );
  },
);

// Kills: ending the follow on a transport-class HTTP error envelope instead of reconnecting.
test("a transport-class HTTP tRPC error on establishment is retried", async () => {
  const event = released("e1");
  await eventsWith(
    (_request, index) =>
      index === 0 ? trpcError("TOO_MANY_REQUESTS") : sse([connected, message(event), ended]),
    async (node, seen) => {
      expect(await collect(node)).toEqual([event]);
      expect(seen).toHaveLength(2);
    },
  );
});

// Kills: retrying transport-class errors without the reconnectAttempts bound.
test("transport-class errors that persist end as transport after reconnectAttempts", async () => {
  await eventsWith(
    () => trpcError("TOO_MANY_REQUESTS"),
    async (node, seen) => {
      expect(await failureOf(collect(node, { ...fast, reconnectAttempts: 2 }))).toMatchObject({
        reason: "transport",
      });
      expect(seen).toHaveLength(3);
    },
  );
});

// Kills: retrying a serialized-error frame that carries an id, which is outside the profile.
test("a serialized-error carrying an id is transport and is not retried", async () => {
  const error = JSON.stringify({
    message: "fixture",
    code: -32603,
    data: { code: "TOO_MANY_REQUESTS" },
  });
  await eventsWith(
    () => sse([connected, frame({ event: "serialized-error", id: "e1", data: error })]),
    async (node, seen) => {
      expect(await failureOf(collect(node))).toMatchObject({ reason: "transport" });
      expect(seen).toHaveLength(1);
    },
  );
});

// Kills: reconnecting after an authoritative HTTP error envelope.
test("an HTTP tRPC error on establishment is classified and not retried", async () => {
  await eventsWith(
    () => trpcError("UNAUTHORIZED"),
    async (node, seen) => {
      expect(await failureOf(collect(node))).toMatchObject({ reason: "client_error" });
      expect(seen).toHaveLength(1);
    },
  );
});

// Kills: reconnecting forever when the node keeps dropping the stream.
test("reconnects are bounded by reconnectAttempts", async () => {
  await eventsWith(
    () => sse([connected]),
    async (node, seen) => {
      expect(await failureOf(collect(node, { ...fast, reconnectAttempts: 2 }))).toMatchObject({
        reason: "transport",
      });
      expect(seen).toHaveLength(3);
    },
  );
});

// Kills: waiting forever on a silent stream instead of reconnecting after idleTimeoutMs.
test("a silent stream is dropped after idleTimeoutMs and resumed", async () => {
  const hold = new AbortController();
  const event = released("e1");
  try {
    await eventsWith(
      (_request, index) =>
        index === 0 ? sse([connected, message(event)], hold.signal) : sse([connected, ended]),
      async (node, seen) => {
        expect(await collect(node, { ...fast, idleTimeoutMs: 200 })).toEqual([event]);
        expect(seen.map(({ lastEventId }) => lastEventId)).toEqual([null, "e1"]);
      },
    );
  } finally {
    hold.abort();
  }
});

// Kills: counting idle drops of an established stream against reconnectAttempts.
test("a quiet stream outlasting the reconnect budget keeps following", async () => {
  const hold = new AbortController();
  const event = released("e1");
  try {
    await eventsWith(
      // Four silent windows exceed (reconnectAttempts + 1) * idleTimeoutMs before the event.
      (_request, index) =>
        index < 4 ? sse([connected], hold.signal) : sse([connected, message(event), ended]),
      async (node, seen) => {
        const options = { ...fast, idleTimeoutMs: 100, reconnectAttempts: 1 };
        expect(await collect(node, options)).toEqual([event]);
        expect(seen).toHaveLength(5);
      },
    );
  } finally {
    hold.abort();
  }
});

// Kills: charging the reconnect after an idle established stream to reconnectAttempts.
test("an idle established stream reconnects even with reconnectAttempts 0", async () => {
  const hold = new AbortController();
  const event = released("e1");
  try {
    await eventsWith(
      (_request, index) =>
        index === 0 ? sse([connected], hold.signal) : sse([connected, message(event), ended]),
      async (node, seen) => {
        const options = { ...fast, idleTimeoutMs: 100, reconnectAttempts: 0 };
        expect(await collect(node, options)).toEqual([event]);
        expect(seen).toHaveLength(2);
      },
    );
  } finally {
    hold.abort();
  }
});

// Kills: treating a silent stream that never sent connected as healthy.
test("a stream silent before connected still counts against reconnectAttempts", async () => {
  const hold = new AbortController();
  try {
    await eventsWith(
      () => sse([":\n"], hold.signal),
      async (node, seen) => {
        const options = { ...fast, idleTimeoutMs: 100, reconnectAttempts: 1 };
        expect(await failureOf(collect(node, options))).toMatchObject({ reason: "transport" });
        expect(seen).toHaveLength(2);
      },
    );
  } finally {
    hold.abort();
  }
});

// Kills: ignoring the caller's abort signal or reconnecting after it fires.
test("aborting the signal ends the iteration without reconnecting", async () => {
  const hold = new AbortController();
  const stop = new AbortController();
  const event = released("e1");
  try {
    await eventsWith(
      () => sse([connected, message(event)], hold.signal),
      async (node, seen) => {
        const events: SandboxEvent[] = [];
        for await (const next of createControlClient(node, fast).events({ signal: stop.signal })) {
          events.push(next);
          stop.abort();
        }
        expect(events).toEqual([event]);
        expect(seen).toHaveLength(1);
      },
    );
  } finally {
    hold.abort();
  }
});

// Kills: delivering frames already decoded from the current chunk after the caller aborts.
test("aborting stops delivery of frames that arrived in the same chunk", async () => {
  const hold = new AbortController();
  const stop = new AbortController();
  const log = ["e1", "e2", "e3"].map(released);
  try {
    await eventsWith(
      () => sse([connected + log.map(message).join("")], hold.signal),
      async (node, seen) => {
        const events: SandboxEvent[] = [];
        for await (const next of createControlClient(node, fast).events({ signal: stop.signal })) {
          events.push(next);
          stop.abort();
        }
        expect(events).toEqual(log.slice(0, 1));
        expect(seen).toHaveLength(1);
      },
    );
  } finally {
    hold.abort();
  }
});

// Kills: dropping the caller's JSON cursor when a stream drops before its first event.
test("a drop before the first event reconnects with the caller's cursor", async () => {
  const event = released("e1");
  await eventsWith(
    (_request, index) => sse(index === 0 ? [connected] : [connected, message(event), ended]),
    async (node, seen) => {
      expect(await collect(node, fast, { lastEventId: "e0" })).toEqual([event]);
      expect(seen.map(({ lastEventId, input }) => [lastEventId, input])).toEqual([
        [null, '{"lastEventId":"e0"}'],
        [null, '{"lastEventId":"e0"}'],
      ]);
    },
  );
});

// Kills: keeping a leading byte order mark, or treating an empty event field as an unknown type.
test.each([
  ["a leading byte order mark", "\uFEFF" + connected],
  ["an empty event field", connected + "event:\n"],
])("%s is accepted as the SSE grammar says", async (_name, prefix) => {
  const event = released("e1");
  await eventsWith(
    () => sse([prefix + message(event), ended]),
    async (node) => {
      expect(await collect(node).catch((error: unknown) => error)).toEqual([event]);
    },
  );
});

// Kills: sending a malformed cursor to the node instead of refusing it locally.
test("a malformed lastEventId is client_error before any request", async () => {
  await eventsWith(
    () => sse([connected, ended]),
    async (node, seen) => {
      expect(await failureOf(collect(node, fast, { lastEventId: "" }))).toMatchObject({
        reason: "client_error",
      });
      expect(seen).toEqual([]);
    },
  );
});
