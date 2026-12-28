import { backendsForPlatform, type LinuxBackendOptions } from "@cell/backends";
import {
  type ArchiveEntry,
  type DependencyCacheStore,
  InputSlots,
  type IsolationUnit,
  LeaseRuntime,
  runPrepare,
  type RunPrepareContext,
  TupleLocks,
} from "@cell/executor";
import { createHash } from "node:crypto";
import { existsSync, readlinkSync, renameSync, statSync } from "node:fs";
import { join } from "node:path";
import { execPath } from "node:process";

import { LinuxContainerBackend } from "#linux-backend";

await Bun.write(Bun.stdout, "HOST-MAIN\n");

export interface HostConfig extends Pick<
  LinuxBackendOptions,
  "workspaceRoot" | "dependencyRoot" | "home" | "configHome" | "containersConfig" | "podmanPath"
> {
  readonly root: string;
  readonly dependencyCacheRoot: string;
  readonly image: string;
  readonly registryHome: string;
  readonly installPath: string;
  readonly replacementPath: string;
  readonly logPath: string;
  readonly leases: {
    readonly sync: string;
    readonly prepare: string;
    readonly replacedSync: string;
    readonly replacedPrepare: string;
  };
  readonly digest: string;
  readonly replacedDigest: string;
}

const limits = { memGiB: 2, cpuPct: 200, pids: 200, timeoutS: 60, outputMaxBytes: 65_536 };
const content = new TextEncoder().encode("synced data");
const entry: ArchiveEntry = {
  path: "result",
  data: content,
  size: content.length,
  mode: 0o640,
  sparse: false,
  type: "file",
  mtime: "10.123",
};

function errorReport(error: unknown): { ok: false; error: string } {
  return { ok: false, error: error instanceof Error ? error.message : String(error) };
}

async function record<T>(operation: () => Promise<T>): Promise<T | ReturnType<typeof errorReport>> {
  try {
    return await operation();
  } catch (error) {
    return errorReport(error);
  }
}

async function completed(operation: () => Promise<void>): Promise<{ ok: true }> {
  await operation();
  return { ok: true };
}

function runtime(
  backend: LinuxContainerBackend,
  { workspaceRoot }: HostConfig,
  leaseId: string,
): LeaseRuntime {
  return new LeaseRuntime({
    backend,
    leaseId,
    workspaceRoot: join(workspaceRoot, leaseId),
    workspace: { origin: "fresh" },
    kind: "check",
    limits,
    now: Date.now,
    nextId: () => "sync",
    leaseState: () => ({ state: "active", expiresAt: Number.MAX_SAFE_INTEGER }),
    publish: (_manifest, _lease, leaseState, signal) =>
      Promise.resolve({ commit: () => !signal.aborted && leaseState().state === "active" }),
    allowedEnv: new Set(),
    isCredentialValue: () => false,
  });
}

function plan(lease: LeaseRuntime): ReturnType<LeaseRuntime["syncPlan"]> {
  return lease.syncPlan([
    {
      path: entry.path,
      type: "file",
      size: entry.size,
      mode: entry.mode,
      mtime: 10_123,
      sha256: createHash("sha256").update(content).digest("hex"),
    },
  ]);
}

async function sync(lease: LeaseRuntime): Promise<object> {
  const planned = await record(() => plan(lease));
  const applied = planned.ok
    ? await record(() =>
        lease.syncApply({ planId: planned.reply.planId, bytes: 2048, entries: [entry] }),
      )
    : errorReport("sync plan failed");
  return { planned, applied };
}

async function exec(lease: LeaseRuntime): Promise<object> {
  const stdout: Uint8Array<ArrayBuffer>[] = [];
  const stderr: Uint8Array<ArrayBuffer>[] = [];
  const outcome = await lease.exec({
    args: {
      execId: "read",
      argv: ["/bin/cat", "result"],
      cwd: ".",
      env: {},
      stdin: null,
      timeoutS: limits.timeoutS,
      outputMaxBytes: limits.outputMaxBytes,
    },
    stdout: (bytes) => stdout.push(Uint8Array.from(bytes)),
    stderr: (bytes) => stderr.push(Uint8Array.from(bytes)),
  });
  return { outcome, stdout: await new Blob(stdout).text(), stderr: await new Blob(stderr).text() };
}

async function leaseLifecycle(backend: LinuxContainerBackend, config: HostConfig): Promise<object> {
  const id = config.leases.sync;
  const lease = runtime(backend, config, id);
  const start = await record(() => lease.start());
  const synchronized = await sync(lease);
  const executed = await record(() => exec(lease));
  const inspected = await record(() => plan(lease));
  const terminate = await record(() =>
    completed(async () => {
      await lease.terminate("released");
      if (lease.isRetired()) throw new Error("workspace lease retired during cleanup");
    }),
  );
  const removal = await record(() => completed(() => backend.removeWorkspaceTree(id)));
  return { start, synchronized, executed, inspected, terminate, removal };
}

function memoryStore(): DependencyCacheStore {
  const entries = new Map<string, { manifestSha256: string }>();
  const quarantine = new Map<string, number>();
  return {
    entry: ({ cacheKey }) => entries.get(cacheKey),
    recordEntry: ({ cacheKey }, value): void => {
      entries.set(cacheKey, value);
    },
    removeEntry: ({ cacheKey }): void => {
      entries.delete(cacheKey);
    },
    quarantine: ({ cacheKey }, until): void => {
      quarantine.set(cacheKey, until);
    },
    quarantinedUntil: ({ cacheKey }) => quarantine.get(cacheKey),
    setView: () => undefined,
    touch: () => undefined,
  };
}

function prepareContext(
  unit: IsolationUnit,
  leaseId: string,
  lockfileDigest: string,
): RunPrepareContext {
  const preparer = unit.dependencies;
  if (preparer === undefined) throw new Error("missing dependency preparer");
  return {
    preparer,
    leaseId,
    lockfileDigest,
    namespace: "e".repeat(64),
    locks: new TupleLocks(),
    slots: new InputSlots(),
    bun: "1.4.3",
    client: "integration-client",
    prepareNetwork: "registry",
    kind: "check",
    signal: new AbortController().signal,
    nowS: () => 0,
    leaseError: () => undefined,
    store: memoryStore(),
    retire: (reason): never => {
      throw new Error(reason);
    },
  };
}

function dependencyLease(
  backend: LinuxContainerBackend,
  { workspaceRoot }: HostConfig,
  leaseId: string,
): Promise<IsolationUnit> {
  return backend.createLease({
    leaseId,
    kind: "check",
    workspaceRoot: join(workspaceRoot, leaseId),
    limits,
  });
}

async function dependencyLifecycle(
  backend: LinuxContainerBackend,
  config: HostConfig,
): Promise<object> {
  const id = config.leases.prepare;
  const unit = await dependencyLease(backend, config, id);
  const context = prepareContext(unit, id, config.digest);
  const prepare = await record(() => runPrepare(context));
  // The second prepare uses the populated store and verifies the published cache entry.
  const verify = await record(() => runPrepare(context));
  const cleanup = await record(() => completed(() => unit.cleanup()));
  const removal = await record(() => completed(() => backend.removeWorkspaceTree(id)));
  return { prepare, verify, cleanup, removal };
}

async function replaceHost(backend: LinuxContainerBackend, config: HostConfig): Promise<object> {
  const lease = runtime(backend, config, config.leases.replacedSync);
  const start = await lease.start();
  if (!start.ok) return { start };

  let unit: IsolationUnit | undefined;
  try {
    const id = config.leases.replacedPrepare;
    unit = await dependencyLease(backend, config, id);
    const context = prepareContext(unit, id, config.replacedDigest);
    const logOffset = statSync(config.logPath).size;
    renameSync(config.replacementPath, config.installPath);
    const image = {
      execPath,
      exists: existsSync(execPath),
      procExe: readlinkSync("/proc/self/exe"),
    };
    const synchronized = await sync(lease);
    const prepare = await record(() => runPrepare(context));
    return { start, logOffset, image, synchronized, prepare };
  } finally {
    await record(() => lease.terminate("released"));
    if (unit !== undefined) await unit.cleanup().catch(() => undefined);
  }
}

async function lifecycle(config: HostConfig): Promise<object> {
  const [backend] = backendsForPlatform("linux", {
    root: config.root,
    workspaceRoot: config.workspaceRoot,
    dependencyRoot: config.dependencyRoot,
    dependencyCacheRoot: config.dependencyCacheRoot,
    home: config.home,
    configHome: config.configHome,
    containersConfig: config.containersConfig,
    podmanPath: config.podmanPath,
    imageAllowlist: [config.image],
    envAllowlist: [],
    registry: { default: config.registryHome + "/", scopes: {}, auth: {} },
    helperEntry: { executable: execPath },
  });
  if (!(backend instanceof LinuxContainerBackend)) throw new Error("missing Linux backend");
  const workspace = await record(() => leaseLifecycle(backend, config));
  const dependency = await record(() => dependencyLifecycle(backend, config));
  const replaced = await record(() => replaceHost(backend, config));
  return { workspace, dependency, replaced };
}

async function main(): Promise<object> {
  const [, , mode, path] = Bun.argv;
  if (mode !== "lifecycle" || path === undefined) throw new Error("expected lifecycle and config");
  // The test owns this private file and writes the matching HostConfig immediately before launching.
  const config = (await Bun.file(path).json()) as HostConfig;
  return await lifecycle(config);
}

await Bun.write(Bun.stdout, JSON.stringify(await record(main)) + "\n");
