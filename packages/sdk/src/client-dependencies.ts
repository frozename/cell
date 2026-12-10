import { randomBytes } from "node:crypto";

import type { RunClientDependencies } from "./client-api.js";
import type { ClientFileSystem } from "./client-filesystem.js";

import { createControl } from "./client-control.js";
import { createLocal } from "./client-local.js";
import { createConnect } from "./client-ssh.js";
import { absolutePath } from "./client-state.js";

export type ClientNode = {
  /** HTTPS tRPC mount point, without a query or procedure name. */
  readonly endpoint: string;
  readonly bearer: string;
  /** SHA256: followed by unpadded standard base64 of the leaf DER SPKI digest. */
  readonly spkiPin: string;
  /** Optional PEM CA for nodes using a private trust root. */
  readonly ca?: string;
};

export type ClientDependencyOptions = Pick<
  RunClientDependencies,
  "writeStdout" | "writeStderr" | "onSigterm" | "deferPolicy"
> & {
  readonly stateDir: string;
  readonly fs: ClientFileSystem;
  readonly nodes: readonly [ClientNode];
  readonly sshBinary: string;
  readonly sshKeyscanBinary?: string;
  readonly identityFile: string;
  readonly gitBinary?: string;
};

/**
 * Wire runClient to one embedder-selected node. State lives in client.json:
 * { client, repositories: [{ worktree, repoKey, untracked? }], execEnv? }.
 * Repository keys are opaque, worktree paths absolute, and untracked defaults
 * to an empty list of exact paths. execEnv supplies explicit name/value pairs
 * (empty by default) and is never resolved from the host environment.
 * A remote-heavy.disabled entry in stateDir disables the client before source reads.
 */
export function createClientDependencies(options: ClientDependencyOptions): RunClientDependencies {
  const stateDir = absolutePath(options.stateDir);
  return {
    control: createControl({ ...options.nodes[0] }),
    connect: createConnect({
      ...options,
      stateDir,
      sshBinary: absolutePath(options.sshBinary),
      identityFile: absolutePath(options.identityFile),
    }),
    readLocal: createLocal(options.fs, stateDir, absolutePath(options.gitBinary ?? "/usr/bin/git")),
    disabled: false,
    nowEpochS: () => Math.floor(Date.now() / 1000),
    sleep: (milliseconds) => Bun.sleep(milliseconds),
    randomExecId: () => randomBytes(16).toString("hex"),
    writeStdout: options.writeStdout,
    writeStderr: options.writeStderr,
    onSigterm: options.onSigterm,
    ...(options.deferPolicy === undefined ? {} : { deferPolicy: options.deferPolicy }),
  };
}
