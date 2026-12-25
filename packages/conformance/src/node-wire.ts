import type { DataPlaneErrorCode, DataPlaneVerb } from "@cell/contract";
import type { ClientGrant, DataExchange, DataExchangeReply } from "@cell/sdk";

import { decodeDataPlaneError, parseRcTrailer } from "@cell/contract";

import type { NodeConformanceHandle } from "./node-types.js";
import type { ConformanceViolation } from "./types.js";

/** Resolves to what the node got wrong, or undefined when it conforms. */
export type NodeCase = {
  readonly check: string;
  readonly run: () => Promise<string | undefined>;
};

const encoder = new TextEncoder();
// Protocol lines are ASCII, so a lossy decode cannot turn other bytes into a valid one.
const decoder = new TextDecoder("utf-8", { ignoreBOM: true });

/** Send a header the SDK would refuse to build, with no body. */
export function sendHeader(
  exchange: DataExchange,
  verb: DataPlaneVerb,
  header: unknown,
): Promise<DataExchangeReply> {
  const line = encoder.encode(JSON.stringify(header) + "\n");
  const stdin = new ReadableStream<Uint8Array>({
    start(controller): void {
      controller.enqueue(line);
      controller.close();
    },
  });
  return exchange(verb, stdin);
}

/** Runs every case in order; a call that throws fails its own case only. */
export async function runCases(cases: readonly NodeCase[]): Promise<ConformanceViolation[]> {
  const violations: ConformanceViolation[] = [];
  for (const { check, run } of cases) {
    try {
      const detail = await run();
      if (detail !== undefined) violations.push({ check, detail });
    } catch (error: unknown) {
      violations.push({ check, detail: String(error) });
    }
  }
  return violations;
}

/** Runs `held` on a fresh lease, releases it, then runs `after` against the released lease. */
export async function withLease(
  node: NodeConformanceHandle,
  group: string,
  held: (grant: ClientGrant) => readonly NodeCase[],
  after: (grant: ClientGrant) => readonly NodeCase[] = () => [],
): Promise<ConformanceViolation[]> {
  let grant: ClientGrant | undefined;
  const acquired = await runCases([
    {
      check: `${group}.acquire`,
      run: async (): Promise<string | undefined> => {
        const reply = await node.control.acquire(node.acquire);
        if (!reply.ok) return `acquire refused: ${reply.reason}`;
        grant = reply;
        return undefined;
      },
    },
  ]);
  if (grant === undefined) return acquired;
  const { leaseId } = grant;
  const violations = await runCases(held(grant));
  const release = await runCases([
    {
      check: `${group}.release`,
      run: async (): Promise<undefined> => {
        await node.control.release({ leaseId });
      },
    },
  ]);
  if (release.length > 0) return [...violations, ...release];
  return [...violations, ...(await runCases(after(grant)))];
}

function trailerOf(stderr: string): ReturnType<typeof parseRcTrailer> {
  return stderr.endsWith("\n")
    ? parseRcTrailer((stderr.slice(0, -1).split("\n").at(-1) ?? "") + "\n")
    : undefined;
}

function describeReply({ rc, stderr }: DataExchangeReply): string {
  const text = decoder.decode(stderr);
  const error = decodeDataPlaneError(text, rc);
  if (error !== undefined) return `a valid ${error.code} error`;
  const kind = trailerOf(text) === undefined ? "no valid result line" : "an RC trailer";
  return `exit ${String(rc)} with ${kind}`;
}

/**
 * An error reply is exactly one valid ERR line, last on stderr, with the code's ssh exit (section
 * 4.7). Every case here fails before a child starts, so stdout is empty.
 */
export function errorFault(reply: DataExchangeReply, code: DataPlaneErrorCode): string | undefined {
  const error = decodeDataPlaneError(decoder.decode(reply.stderr), reply.rc);
  if (error?.code !== code) return `expected a ${code} error, received ${describeReply(reply)}`;
  return reply.stdout.length === 0 ? undefined : `the ${code} error carries stdout`;
}

/** A silent child leaves the trailer as the only protocol line (section 4.4). */
export function completionFault(reply: DataExchangeReply, childRc: number): string | undefined {
  const stderr = decoder.decode(reply.stderr);
  const trailer = trailerOf(stderr);
  if (trailer === undefined)
    return `expected an RC trailer as the final stderr line, received ${describeReply(reply)}`;
  const earlier = stderr.split("\n").slice(0, -2);
  if (earlier.some((line) => line.startsWith("@@SANDBOX-") || line.startsWith("sandbox-exec: ")))
    return "another protocol line precedes the RC trailer";
  if (trailer.rc !== reply.rc)
    return `the trailer rc is ${String(trailer.rc)} but the exchange exited ${String(reply.rc)}`;
  return reply.rc === childRc
    ? undefined
    : `the child exited ${String(childRc)} but the node reported ${String(reply.rc)}`;
}
