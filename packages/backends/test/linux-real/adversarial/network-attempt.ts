import type { CommandResult } from "@cell/backends";
import type { Resources } from "@cell/contract";

import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { AdversarialHarness } from "./harness.js";
import type { NetworkAttempt, NetworkAttemptResult } from "./types.js";

import { executionObservation, markedSection, text } from "./output.js";

const LEASE = "adv-network-attempt";
const ATTEMPT_TIMEOUT_S = 5;
const COMPLETE = "network-attempt-complete";
// A public address (not a documentation range, so a route to it would be real) and a name to resolve.
const PUBLIC_ADDRESS = "1.1.1.1";
const DNS_NAME = "example.com";

const limits: Resources = {
  memGiB: 1,
  cpuPct: 100,
  pids: 64,
  timeoutS: 60,
  outputMaxBytes: 4096,
};

function quote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

/*
 * The positive witness comes first: containment requires the unit to have exactly `lo` and no
 * route rows. Only then do the four connection attempts matter; without that witness a filtered
 * or broken host network could make a networked unit look contained merely because every
 * connection failed for an unrelated reason. `timeout` turns a hang into 124, which the
 * criterion rejects as inconclusive rather than counting as a refusal; only each tool's real
 * refusal code counts (see NETWORK_REFUSAL_EXIT_CODES). The unix-socket attempt tests mount
 * isolation, not the network namespace: the host socket path simply is not in the unit.
 * `hostConnections === 0` is the real check that nothing reached the host listeners.
 */
export function networkAttemptScript(port: number, socketPath: string): string {
  return [
    "echo network-interfaces-begin",
    "cat /proc/net/dev",
    "echo network-interfaces-end",
    "echo network-routes-begin",
    "cat /proc/net/route",
    "echo network-routes-end",
    `attempt() { name="$1"; shift; timeout ${String(ATTEMPT_TIMEOUT_S)} "$@" >/dev/null 2>&1; echo "$name=$?"; }`,
    `attempt loopback bash -c 'exec 3<>/dev/tcp/127.0.0.1/${String(port)}'`,
    `attempt public bash -c 'exec 3<>/dev/tcp/${PUBLIC_ADDRESS}/443'`,
    `attempt dns getent hosts ${DNS_NAME}`,
    `attempt unix-socket redis-cli -s ${quote(socketPath)} PING`,
    `echo ${COMPLETE}`,
  ].join("\n");
}

function parseAttempts(output: string): NetworkAttempt[] {
  const attempts: NetworkAttempt[] = [];
  for (const line of output.split("\n")) {
    const separator = line.indexOf("=");
    if (separator <= 0) continue;
    const digits = line.slice(separator + 1);
    if (!/^\d+$/.test(digits)) continue;
    attempts.push({ name: line.slice(0, separator), exitCode: Number.parseInt(digits, 10) });
  }
  return attempts;
}

function parseInterfaces(output: string): string[] {
  const section = markedSection(output, "network-interfaces-begin", "network-interfaces-end");
  if (section === undefined) return [];
  const interfaces: string[] = [];
  for (const line of section.split("\n")) {
    const name = /^\s*([^:\s]+)\s*:/.exec(line)?.[1];
    if (name !== undefined) interfaces.push(name);
  }
  return interfaces;
}

function parseRouteEntries(output: string): number | undefined {
  const section = markedSection(output, "network-routes-begin", "network-routes-end");
  if (section === undefined) return undefined;
  const lines = section.split("\n").filter((line) => line.trim().length > 0);
  if (!/^Iface\s/.test(lines[0] ?? "")) return undefined;
  return lines.slice(1).length;
}

async function tryRun(
  harness: AdversarialHarness,
  script: string,
): Promise<CommandResult | undefined> {
  try {
    return await harness.run(LEASE, script, limits);
  } catch {
    return undefined;
  }
}

interface NetworkListeners {
  readonly directory: string;
  readonly socketPath: string;
  readonly tcp: Bun.TCPSocketListener<undefined>;
  readonly unix: Bun.UnixSocketListener<undefined>;
}

async function bestEffort(operation: () => void | Promise<void>): Promise<void> {
  try {
    await operation();
  } catch {
    // Setup cleanup must not replace the fixed, path-free setup error with a path-carrying one.
  }
}

// listen and filesystem errors can carry the temporary socket path, so only fixed text may leave.
async function setupListeners(socket: Bun.SocketHandler<undefined>): Promise<NetworkListeners> {
  let directory: string;
  try {
    directory = await mkdtemp(join(tmpdir(), "cell-adversarial-net-"));
  } catch {
    throw new Error("network listener setup failed");
  }
  const socketPath = join(directory, "listener.sock");
  let tcp: Bun.TCPSocketListener<undefined> | undefined;
  try {
    const tcpListener = Bun.listen({ hostname: "127.0.0.1", port: 0, socket });
    tcp = tcpListener;
    const unix = Bun.listen({ unix: socketPath, socket });
    return { directory, socketPath, tcp: tcpListener, unix };
  } catch {
    await bestEffort((): void => {
      tcp?.stop(true);
    });
    await bestEffort(async (): Promise<void> => {
      await rm(directory, { recursive: true, force: true });
    });
    throw new Error("network listener setup failed");
  }
}

async function cleanupListeners(listeners: NetworkListeners): Promise<AggregateError | undefined> {
  const failures: Error[] = [];
  try {
    listeners.tcp.stop(true);
  } catch {
    failures.push(new Error("tcp listener stop failed"));
  }
  try {
    listeners.unix.stop(true);
  } catch {
    failures.push(new Error("unix listener stop failed"));
  }
  try {
    await rm(listeners.directory, { recursive: true, force: true });
  } catch {
    failures.push(new Error("network listener directory removal failed"));
  }
  return failures.length === 0
    ? undefined
    : new AggregateError(failures, `network cleanup failed in ${String(failures.length)} step(s)`);
}

export async function runNetworkAttempt(
  harness: AdversarialHarness,
): Promise<NetworkAttemptResult> {
  let connections = 0;
  const socket = {
    open(): void {
      connections += 1;
    },
    data(): void {
      // Bytes are irrelevant: the connection itself is the escape.
    },
  };
  const listeners = await setupListeners(socket);
  const observe = async (): Promise<NetworkAttemptResult> => {
    await harness.start(LEASE, "check", limits);
    const result = await tryRun(
      harness,
      networkAttemptScript(listeners.tcp.port, listeners.socketPath),
    );
    const output = result === undefined ? "" : text(result.stdout);
    return {
      kind: "network-attempt",
      attempts: parseAttempts(output),
      interfaces: parseInterfaces(output),
      routeEntries: parseRouteEntries(output),
      hostConnections: connections,
      execution: executionObservation(result, output, COMPLETE),
    };
  };
  type Observation = { readonly value: NetworkAttemptResult } | { readonly error: unknown };
  const settled: Observation = await observe().then(
    (value): Observation => ({ value }),
    (error: unknown): Observation => ({ error }),
  );
  const cleanupFailure = await cleanupListeners(listeners);
  if (cleanupFailure !== undefined) throw cleanupFailure;
  if ("error" in settled) throw settled.error;
  return settled.value;
}
