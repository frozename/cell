import type { ClientGrant, RunClientDependencies } from "@cell/sdk";

import {
  type DataPlaneVerb,
  type EpochS,
  type ExportPlanResponse,
  type ExportReadResponse,
  type ManifestEntry,
  prepareExportArchive,
} from "@cell/contract";
import { createHash } from "node:crypto";

export const argv = [
  "run",
  "--worktree",
  "/repo",
  "--cwd",
  ".",
  "--class",
  "test",
  "--local",
  "defer",
  "--shadow",
  "never",
  "--tag",
  "tag",
  "--",
  "bun",
  "test",
];

export const verbs: readonly [DataPlaneVerb, ...DataPlaneVerb[]] = [
  "hello",
  "version",
  "sync-plan",
  "sync-apply",
  "prepare",
  "exec",
  "run",
  "signal",
];

export function execToken(
  iat: EpochS,
  expiresAt: EpochS,
  kind = "check",
  granted: readonly DataPlaneVerb[] = verbs,
): string {
  const claims = {
    v: 1,
    aud: "cell:sandbox-exec",
    node: "node",
    leaseId: "lease",
    client: "client",
    kind,
    class: `${kind}-m`,
    workspaceKey: "workspace",
    verbs: granted,
    iat,
    exp: Math.min(expiresAt, iat + 900),
  };
  const payload = btoa(JSON.stringify(claims))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "");
  return payload + "." + "A".repeat(43);
}

export function grant(kind: "check" | "build" = "check"): ClientGrant {
  const expiresAt = kind === "check" ? 900 : 1800;
  return {
    ok: true,
    leaseId: "lease",
    execToken: execToken(0, expiresAt, kind),
    expiresAt,
    class: `${kind}-m`,
    kind,
    flavour: "linux-container",
    node: "node",
    workspaceKey: "workspace",
    limits: { timeoutS: 400, outputMaxBytes: 1000, memGiB: 2, cpuPct: 100, pids: 32 },
    ssh: {
      host: "node.example.com",
      port: 2222,
      user: "sandbox",
      hostKeyFingerprint: "SHA256:" + "A".repeat(43),
    },
  };
}

export const sourceFile = {
  path: "file",
  type: "file",
  mode: 0o644,
  mtime: 0,
  size: 4,
  sha256: "3a6eb0790f39ac87c94f3856b2dd2c5d110e6811602261a9a923d3bb23adc8b7",
} as const satisfies ManifestEntry;

type DataClient = Awaited<ReturnType<RunClientDependencies["connect"]>>;

export function hello(advertised: readonly DataPlaneVerb[] = verbs): string {
  return (
    JSON.stringify({
      protocol: 3,
      contract: "v1",
      flavour: "linux-container",
      toolchains: { bun: ["1.4.3"] },
      root: "/workspace",
      verbs: advertised,
    }) + "\n"
  );
}

export const local: Awaited<ReturnType<RunClientDependencies["readLocal"]>> = {
  client: "client",
  repoKey: "repo",
  allowlisted: true,
  disabled: false,
  allowlistedExecEnv: {},
  snapshot: { manifest: [], entries: [] },
};

export function dependencies(
  overrides: Partial<RunClientDependencies> = {},
): RunClientDependencies {
  return {
    control: {
      acquire: () => Promise.resolve({ ok: false, reason: "PoolMemoryExhausted", detail: "busy" }),
      release: () => Promise.resolve(),
      renew: () => Promise.reject(new Error("unexpected renewal")),
    },
    connect: () => Promise.reject(new Error("unexpected connection")),
    readLocal: () => Promise.resolve(local),
    disabled: false,
    nowEpochS: () => 0,
    sleep: () => new Promise(() => undefined),
    randomExecId: () => "0123456789abcdef0123456789abcdef",
    writeStdout: () => undefined,
    writeStderr: () => undefined,
    onSigterm: () => () => undefined,
    ...overrides,
  };
}

export function dataClient(overrides: Partial<DataClient> = {}): DataClient {
  return {
    hello: () => Promise.resolve(hello()),
    syncPlan: () => Promise.resolve({ planId: "plan", need: [], remove: [] }),
    syncApply: () => Promise.resolve(),
    prepare: () => Promise.resolve({ cacheKey: "a".repeat(64), hit: false, secs: 0 }),
    signal: () => Promise.resolve(),
    exec: () => Promise.resolve({ rc: 0, timedOut: false, stdout: "", stderr: "" }),
    exportPlan: () => Promise.reject(new Error("unexpected export-plan")),
    exportRead: () => Promise.reject(new Error("unexpected export-read")),
    ...overrides,
  };
}

export function leased(
  data: Partial<DataClient> = {},
  overrides: Partial<RunClientDependencies> = {},
): RunClientDependencies {
  const deps = dependencies(overrides);
  return {
    ...deps,
    control: overrides.control ?? { ...deps.control, acquire: () => Promise.resolve(grant()) },
    connect: overrides.connect ?? ((): Promise<DataClient> => Promise.resolve(dataClient(data))),
  };
}

export function recordOutput(): {
  stdout: () => string;
  stderr: () => string;
  sinks: Pick<RunClientDependencies, "writeStdout" | "writeStderr">;
} {
  const stdout: string[] = [];
  const stderr: string[] = [];
  return {
    stdout: (): string => stdout.join(""),
    stderr: (): string => stderr.join(""),
    sinks: {
      writeStdout: (text: string): void => {
        stdout.push(text);
      },
      writeStderr: (text: string): void => {
        stderr.push(text);
      },
    },
  };
}

const sha256 = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");

/** An export tar of these files as the node writes it, with the plan and reply line that match it. */
export async function exportTar(files: readonly { path: string; data: Uint8Array }[]): Promise<{
  body: Uint8Array;
  plan: ExportPlanResponse;
  line: ExportReadResponse;
}> {
  const chunks: Uint8Array[] = [];
  for await (const chunk of prepareExportArchive(files).stream()) chunks.push(chunk);
  const body = new Uint8Array(Buffer.concat(chunks));
  const planned = files.map(({ path, data }) => ({
    path,
    sha256: sha256(data),
    size: data.length,
  }));
  return {
    body,
    plan: {
      files: planned,
      totalBytes: planned.reduce((total, { size }) => total + size, 0),
      totalFiles: planned.length,
    },
    line: { bytes: body.length, sha256: sha256(body) },
  };
}
