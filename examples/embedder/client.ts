import type { ControlPlane, ControlResult, NodeService } from "@cell/node";

import {
  createClientDependencies,
  createExchangeConnect,
  type DataExchange,
  DeferError,
  runClient,
  type RunClientDependencies,
} from "@cell/sdk";
import { join } from "node:path";

import { demoFileSystem } from "./client-fs.js";
import { clientId } from "./credentials.js";

type Control = RunClientDependencies["control"];
type Local = { stateDir: string; worktree: string; gitBinary: string };

function unwrap<T>(reply: ControlResult<T>): T {
  if (!reply.ok) {
    throw new DeferError(
      reply.error.code === "INTERNAL_SERVER_ERROR" ? "transport" : "client_error",
    );
  }
  return reply.data;
}

function controlAdapter(plane: ControlPlane, bearer: string): Control {
  return {
    async acquire(input): ReturnType<Control["acquire"]> {
      return unwrap(await plane.acquire({ bearer, input }));
    },
    async renew(input): ReturnType<Control["renew"]> {
      return unwrap(await plane.renew({ bearer, input }));
    },
    async release(input): Promise<void> {
      unwrap(await plane.release({ bearer, input }));
    },
  };
}

function nodeExchange(service: NodeService): DataExchange {
  return async (verb, stdin) => {
    const stdout: Uint8Array[] = [];
    const stderr: Uint8Array[] = [];
    const rc = await service.handle({
      clientId,
      originalCommand: verb,
      stdin,
      stdout: (bytes) => stdout.push(bytes.slice()),
      stderr: (bytes) => stderr.push(bytes.slice()),
    });
    return { rc, stdout: Buffer.concat(stdout), stderr: Buffer.concat(stderr) };
  };
}

export async function runDemo(
  service: NodeService,
  bearer: string,
  { stateDir, worktree, gitBinary }: Local,
): Promise<number> {
  const defaults = createClientDependencies({
    fs: demoFileSystem(new Set([stateDir, worktree])),
    stateDir,
    gitBinary,
    // The factory requires transport fields even though neither network adapter is used below.
    nodes: [
      { endpoint: "https://node.example.com/trpc", bearer, spkiPin: "SHA256:" + "A".repeat(43) },
    ],
    sshBinary: join(stateDir, "unused-ssh"),
    identityFile: join(stateDir, "unused-identity"),
    writeStdout: (line) => process.stdout.write(line),
    writeStderr: (line) => process.stderr.write(line),
    onSigterm(handler): () => void {
      process.on("SIGTERM", handler);
      return () => {
        process.off("SIGTERM", handler);
      };
    },
  });

  return await runClient(
    [
      "run",
      "--worktree",
      worktree,
      "--cwd",
      ".",
      "--class",
      "test",
      "--local",
      "defer",
      "--shadow",
      "never",
      "--tag",
      "embedder-demo",
      "--",
      "bun",
      "demo.ts",
    ],
    {
      ...defaults,
      control: controlAdapter(service.control, bearer),
      connect: createExchangeConnect(nodeExchange(service)),
      // The SDK's renewal sleep should not keep a completed one-shot process alive.
      sleep: (ms) =>
        new Promise((resolve) => {
          setTimeout(resolve, ms).unref();
        }),
    },
  );
}
