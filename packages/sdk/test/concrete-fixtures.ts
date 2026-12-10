import { mkdtemp, realpath, rm } from "node:fs/promises";
import { createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { ClientDependencyOptions } from "../src/index.js";

import { fixtureFs } from "./concrete-fs.js";

export async function inTemp<T>(run: (dir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(join(await realpath(tmpdir()), "cell-sdk-"));
  try {
    return await run(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

export function options(stateDir: string): ClientDependencyOptions {
  return {
    stateDir,
    fs: fixtureFs,
    nodes: [{ endpoint: "https://example.invalid/trpc", bearer: "fixture", spkiPin: "" }],
    sshBinary: "/usr/bin/ssh",
    identityFile: join(stateDir, "identity"),
    writeStdout: () => undefined,
    writeStderr: () => undefined,
    onSigterm: () => () => undefined,
  };
}

export async function failureOf(promise: Promise<unknown>): Promise<unknown> {
  return await promise.catch((error: unknown) => error);
}

export async function withSilentTcp(
  run: (port: number, accepted: () => number, watchdogFired: () => boolean) => Promise<void>,
): Promise<void> {
  const sockets = new Set<Socket>();
  let count = 0;
  let expired = false;
  const server = createServer((socket) => {
    count++;
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("Missing TCP address");
  const closeSockets = (): void => {
    for (const socket of sockets) socket.destroy();
  };
  // A missing SDK deadline should fail an assertion instead of stranding the fixture.
  const watchdog = setTimeout(() => {
    expired = true;
    closeSockets();
  }, 2500);
  try {
    await run(
      address.port,
      () => count,
      () => expired,
    );
  } finally {
    clearTimeout(watchdog);
    closeSockets();
    await new Promise<void>((resolve) => {
      server.close(() => {
        resolve();
      });
    });
  }
}

export async function runTool(cmd: string[], cwd: string): Promise<void> {
  const child = Bun.spawn({ cmd, cwd, stdout: "ignore", stderr: "pipe" });
  const [rc, errors] = await Promise.all([child.exited, new Response(child.stderr).text()]);
  if (rc !== 0) throw new Error(`Fixture command failed: ${errors}`);
}
