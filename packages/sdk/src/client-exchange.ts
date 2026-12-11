import { AcquireResponseSchema, type DataPlaneVerb } from "@cell/contract";

import { DeferError, type RunClientDependencies } from "./client-api.js";
import {
  type DataBody,
  type DataSend,
  dataTransport,
  encodeHeader,
  replyCap,
} from "./client-data.js";

export type DataExchangeReply = {
  readonly rc: number;
  readonly stdout: Uint8Array;
  readonly stderr: Uint8Array;
};

/**
 * One data-plane verb. Stdin carries the header line, then any body.
 * Resolve once the node has replied and both output streams are complete.
 * The embedder bounds the exchange's duration.
 */
export type DataExchange = (
  verb: DataPlaneVerb,
  stdin: ReadableStream<Uint8Array>,
) => Promise<DataExchangeReply>;

async function* stdinChunks(
  header: Uint8Array,
  body: DataBody | undefined,
  invalidLength: () => never,
): AsyncGenerator<Uint8Array, void> {
  yield header;
  if (body === undefined) return;
  let length = 0;
  for await (const chunk of body.archive) {
    length += chunk.length;
    if (length > body.bytes) invalidLength();
    yield chunk;
  }
  if (length !== body.bytes) invalidLength();
}

function exchangeStdin(chunks: AsyncGenerator<Uint8Array, void>): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>(
    {
      async pull(controller): Promise<void> {
        const chunk = await chunks.next();
        if (chunk.done === true) controller.close();
        else controller.enqueue(chunk.value);
      },
      async cancel(): Promise<void> {
        await chunks.return(undefined);
      },
    },
    { highWaterMark: 0 },
  );
}

async function exchangeReply(
  exchange: DataExchange,
  verb: DataPlaneVerb,
  stdin: ReadableStream<Uint8Array>,
): Promise<DataExchangeReply> {
  try {
    return await exchange(verb, stdin);
  } catch (error: unknown) {
    if (error instanceof DeferError) throw error;
    throw new DeferError("transport");
  }
}

/** Connect over an in-process data-plane exchange without imposing a timeout. */
export function createExchangeConnect(exchange: DataExchange): RunClientDependencies["connect"] {
  const send: DataSend = async (request, body, exec) => {
    const header = encodeHeader(request);
    let bodyError: DeferError | undefined;
    const stdin = exchangeStdin(
      stdinChunks(header, body, () => {
        bodyError = new DeferError("client_error");
        throw bodyError;
      }),
    );
    const reply = await exchangeReply(exchange, request.verb, stdin);
    if (bodyError !== undefined) throw bodyError;
    const cap = replyCap(exec);
    if (reply.stdout.length > cap || reply.stderr.length > cap) throw new DeferError("transport");
    return { rc: reply.rc, stdout: reply.stdout, stderr: reply.stderr, sent: true };
  };
  return (grant) => {
    const parsed = AcquireResponseSchema.safeParse(grant);
    if (!parsed.success || !parsed.data.ok) return Promise.reject(new DeferError("transport"));
    return Promise.resolve(dataTransport(send));
  };
}
