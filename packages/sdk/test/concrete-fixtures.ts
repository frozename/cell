import { mkdtemp, realpath, rm } from "node:fs/promises";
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

export async function runTool(cmd: string[], cwd: string): Promise<void> {
  const child = Bun.spawn({ cmd, cwd, stdout: "ignore", stderr: "pipe" });
  const [rc, errors] = await Promise.all([child.exited, new Response(child.stderr).text()]);
  if (rc !== 0) throw new Error(`Fixture command failed: ${errors}`);
}
