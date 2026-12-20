import type { NodeService } from "@cell/node";

import { formatDeferMarker } from "@cell/contract";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setInterval } from "node:timers/promises";

import { runDemo } from "./client.js";
import { parseConfig, SetupError } from "./config.js";
import { clientId, issueDemoCredential } from "./credentials.js";
import { confinedIO } from "./local-fs.js";
import { openNode } from "./node.js";

async function git(binary: string, cwd: string, args: string[]): Promise<void> {
  const child = Bun.spawn([binary, ...args], {
    cwd,
    env: { GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: join(cwd, "unused-git-config") },
    stdin: "ignore",
    stdout: "ignore",
    stderr: "ignore",
  });
  if ((await child.exited) !== 0) throw new Error("Could not stage the demo source");
}

async function prepareClient(
  scratch: string,
  gitBinary: string,
): Promise<{
  stateDir: string;
  worktree: string;
  gitBinary: string;
}> {
  const stateDir = join(scratch, "state");
  const worktree = join(scratch, "worktree");
  await confinedIO(scratch, stateDir, mkdir, { mode: 0o700, recursive: false });
  await confinedIO(scratch, worktree, mkdir, { mode: 0o700, recursive: false });
  await confinedIO(
    worktree,
    join(worktree, "demo.ts"),
    writeFile,
    'process.stdout.write("hello from cell\\n");\n',
  );
  await confinedIO(worktree, join(worktree, ".bun-version"), writeFile, "1.4.3\n");
  await git(gitBinary, worktree, ["init", "--quiet", "--template="]);
  await git(gitBinary, worktree, ["add", "--", "demo.ts", ".bun-version"]);
  await confinedIO(
    stateDir,
    join(stateDir, "client.json"),
    writeFile,
    JSON.stringify({ client: clientId, repositories: [{ worktree, repoKey: "demo-repo" }] }),
    { mode: 0o600 },
  );
  return { stateDir, worktree, gitBinary };
}

export async function sweepEmbedder(
  service: { readonly control: Pick<NodeService["control"], "sweep"> },
  signal: AbortSignal,
  intervalMs = 1000,
): Promise<void> {
  try {
    for await (const _tick of setInterval(intervalMs, undefined, { ref: false, signal })) {
      try {
        await service.control.sweep();
      } catch {
        if (!signal.aborted) console.error("Demo node sweep failed");
      }
    }
  } catch {
    if (!signal.aborted) console.error("Demo node sweep stopped");
  }
}

async function close(service: NodeService): Promise<void> {
  try {
    await service.close();
  } catch {
    // Cleanup diagnostics cannot replace an already-final command result.
    console.error("Demo node cleanup failed");
  }
}

async function main(args: readonly string[]): Promise<number> {
  const config = parseConfig(args);
  if (config === undefined) {
    console.error(
      "Usage: bun examples/embedder/main.ts <absolute-node-root> <image@sha256:digest>",
    );
    return 64;
  }
  const gitBinary = Bun.which("git");
  if (gitBinary === null) throw new SetupError("Git is required");
  const temp = tmpdir();
  const tempRoot = await confinedIO<Promise<string>, ["utf8"]>(temp, temp, realpath, "utf8");
  const scratch = await confinedIO<Promise<string>, ["utf8"]>(
    tempRoot,
    join(tempRoot, "cell-embedder-"),
    mkdtemp,
    "utf8",
  );
  try {
    const local = await prepareClient(scratch, gitBinary);
    const { bearer, nodeCredentials } = issueDemoCredential();
    const service = await openNode(config, nodeCredentials);
    const stop = new AbortController();
    const sweeping = sweepEmbedder(service, stop.signal);
    try {
      return await runDemo(service, bearer, local);
    } finally {
      stop.abort();
      await sweeping;
      await close(service);
    }
  } finally {
    try {
      await confinedIO(tempRoot, scratch, rm, { recursive: true, force: true });
    } catch {
      console.error("Demo client cleanup failed");
    }
  }
}

if (import.meta.main) {
  try {
    process.exitCode = await main(process.argv.slice(2));
  } catch (error: unknown) {
    console.error(error instanceof SetupError ? error.message : "Demo setup failed");
    console.error(formatDeferMarker("client_error"));
    process.exitCode = 75;
  }
}
