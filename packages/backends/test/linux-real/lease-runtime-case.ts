import {
  type ArchiveEntry,
  type IsolationBackend,
  LeaseRuntime,
  type LeaseState,
  type WorkspacePublisher,
} from "@cell/executor";
import { expect } from "bun:test";
import { createHash } from "node:crypto";

export async function verifyLeaseRuntime(
  backend: IsolationBackend,
  leaseId: string,
  workspaceRoot: string,
  limits: ConstructorParameters<typeof LeaseRuntime>[0]["limits"],
): Promise<void> {
  const runtime = new LeaseRuntime({
    backend,
    leaseId,
    workspaceRoot,
    workspace: { origin: "fresh" },
    kind: "check",
    limits,
    now: Date.now,
    nextId: (): string => "sync",
    leaseState: (): LeaseState => ({ state: "active", expiresAt: Number.MAX_SAFE_INTEGER }),
    publish: (_manifest, _lease, leaseState, signal): ReturnType<WorkspacePublisher> =>
      Promise.resolve({ commit: () => !signal.aborted && leaseState().state === "active" }),
    allowedEnv: new Set(),
    isCredentialValue: (): boolean => false,
  });
  expect(await runtime.start()).toMatchObject({ ok: true });
  const data = new TextEncoder().encode("synced data");
  const entry: ArchiveEntry = {
    path: "result",
    data,
    size: data.length,
    mode: 0o640,
    sparse: false,
    type: "file",
    mtime: "10.123",
  };
  expect(
    runtime.syncPlan(
      [
        {
          path: entry.path,
          type: "file",
          size: entry.size,
          mode: entry.mode,
          mtime: 10_123,
          sha256: createHash("sha256").update(data).digest("hex"),
        },
      ],
      [],
    ),
  ).toEqual({ ok: true, reply: { planId: "sync", need: ["result"], remove: [] } });
  expect(await runtime.syncApply({ planId: "sync", bytes: 2048, entries: [entry] })).toEqual({
    ok: true,
    reply: { applied: 1, bytes: 2048 },
  });
  const stdout: Uint8Array<ArrayBuffer>[] = [];
  const stderr: Uint8Array<ArrayBuffer>[] = [];
  expect(
    await runtime.exec({
      args: {
        execId: "read",
        argv: ["/bin/cat", "result"],
        cwd: ".",
        env: {},
        stdin: null,
        timeoutS: limits.timeoutS,
        outputMaxBytes: limits.outputMaxBytes,
      },
      stdout: (bytes) => {
        stdout.push(Uint8Array.from(bytes));
      },
      stderr: (bytes) => {
        stderr.push(Uint8Array.from(bytes));
      },
    }),
  ).toMatchObject({
    ok: true,
    result: { rc: 0, timedOut: false },
    outputLimited: false,
    retireSlot: false,
  });
  expect(await new Blob(stdout).text()).toBe("synced data");
  expect(stderr).toEqual([]);
  await runtime.terminate("released");
  expect(runtime.isRetired()).toBe(false);
}
