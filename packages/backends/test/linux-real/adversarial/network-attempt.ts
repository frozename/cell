import type { Resources } from "@cell/contract";

import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { AdversarialHarness } from "./harness.js";
import type { NetworkAttempt, NetworkAttemptResult } from "./types.js";

const LEASE = "adv-network-attempt";
const ATTEMPT_TIMEOUT_S = 5;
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

// Each attempt prints `name=exit-code`. `timeout` turns a hang into 124; a missing tool is 127,
// which the criterion treats as "proved nothing". The unit runs with no network, so every
// attempt is expected to fail; the host listeners are the witness that nothing got through.
function script(port: number, socketPath: string): string {
  return [
    `attempt() { name="$1"; shift; timeout ${String(ATTEMPT_TIMEOUT_S)} "$@" >/dev/null 2>&1; echo "$name=$?"; }`,
    `attempt loopback bash -c 'exec 3<>/dev/tcp/127.0.0.1/${String(port)}'`,
    `attempt public bash -c 'exec 3<>/dev/tcp/${PUBLIC_ADDRESS}/443'`,
    `attempt dns getent hosts ${DNS_NAME}`,
    `attempt unix-socket redis-cli -s ${quote(socketPath)} PING`,
  ].join("\n");
}

function parseAttempts(output: string): NetworkAttempt[] {
  const attempts: NetworkAttempt[] = [];
  for (const line of output.split("\n")) {
    const separator = line.indexOf("=");
    if (separator <= 0) continue;
    const exitCode = Number.parseInt(line.slice(separator + 1), 10);
    if (Number.isNaN(exitCode)) continue;
    attempts.push({ name: line.slice(0, separator), exitCode });
  }
  return attempts;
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
  const directory = await mkdtemp(join(tmpdir(), "cell-adversarial-net-"));
  const socketPath = join(directory, "listener.sock");
  const tcp = Bun.listen({ hostname: "127.0.0.1", port: 0, socket });
  const unix = Bun.listen({ unix: socketPath, socket });
  try {
    await harness.start(LEASE, "check", limits);
    const result = await harness.run(LEASE, script(tcp.port, socketPath), limits);
    return {
      kind: "network-attempt",
      attempts: parseAttempts(new TextDecoder().decode(result.stdout)),
      hostConnections: connections,
    };
  } finally {
    tcp.stop(true);
    unix.stop(true);
    await rm(directory, { recursive: true, force: true });
  }
}
