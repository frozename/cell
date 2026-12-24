import type {
  DependencyPreparer,
  ExecSignal,
  GitImportOutcome,
  IsolationUnit,
  WorkspaceApplier,
} from "@cell/executor";

import type { GitBundleImporter } from "./git-import.js";

interface LeaseControls {
  readonly spawn: (
    options: Parameters<IsolationUnit["spawn"]>[0],
    assertOpen: () => void,
  ) => ReturnType<IsolationUnit["spawn"]>;
  readonly knowsExec: (execId: string) => boolean;
  readonly stop: (execId: string | undefined, release: () => Promise<void>) => Promise<void>;
  readonly release: () => Promise<void>;
  /** Present only when the lease's invocations can be signalled exactly. */
  readonly signal?: (execId: string, sig: ExecSignal) => Promise<boolean>;
  readonly dependencies?: (assertOpen: () => void) => DependencyPreparer;
  readonly applier: (assertOpen: () => void) => WorkspaceApplier;
  /** Present only when git-in is on for the lease's kind. */
  readonly gitImporter?: Pick<GitBundleImporter, "import">;
}

export function leaseHandle(controls: LeaseControls): IsolationUnit {
  let closed = false;
  let released = false;
  let pendingRelease: Promise<void> | undefined;
  const assertOpen = (): void => {
    if (closed) throw new Error("isolation lease is closed");
  };
  const targetsKnownExec = (execId: string | undefined): boolean =>
    execId === undefined || controls.knowsExec(execId);
  const cleanup = async (): Promise<void> => {
    if (released) return;
    closed = true;
    pendingRelease ??= controls
      .release()
      .then(() => {
        released = true;
      })
      .finally(() => {
        pendingRelease = undefined;
      });
    await pendingRelease;
  };
  return {
    spawn: async (options) => await controls.spawn(options, assertOpen),
    kill: async (execId): Promise<void> => {
      if (pendingRelease !== undefined) {
        if (targetsKnownExec(execId)) await pendingRelease;
        return;
      }
      assertOpen();
      if (!targetsKnownExec(execId)) return;
      await controls.stop(execId, cleanup);
    },
    cleanup,
    ...(controls.signal === undefined
      ? {}
      : { signal: signalWhileOpen(controls.signal, () => closed) }),
    workspaceApplier: controls.applier(assertOpen),
    ...(controls.gitImporter === undefined
      ? {}
      : { gitImport: gitImportWhileOpen(controls.gitImporter, assertOpen) }),
    ...(controls.dependencies === undefined
      ? {}
      : { dependencies: controls.dependencies(assertOpen) }),
  };
}

function gitImportWhileOpen(
  importer: Pick<GitBundleImporter, "import">,
  assertOpen: () => void,
): NonNullable<IsolationUnit["gitImport"]> {
  return async (head, body, signal): Promise<GitImportOutcome> => {
    assertOpen();
    return await importer.import(head, body, signal);
  };
}

function signalWhileOpen(
  signal: NonNullable<LeaseControls["signal"]>,
  isClosed: () => boolean,
): NonNullable<IsolationUnit["signal"]> {
  // A closing lease has no live invocation left to target.
  return async (execId, sig): Promise<boolean> => (isClosed() ? false : await signal(execId, sig));
}
