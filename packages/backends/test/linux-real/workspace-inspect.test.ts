import type { IsolationUnit, LeaseState, WorkspacePublisher } from "@cell/executor";

import { LeaseRuntime, SyncReject } from "@cell/executor";
import { expect } from "bun:test";
import { createHash } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getgid, getuid } from "node:process";

import { LinuxContainerBackend } from "#linux-backend";

import { realPodmanGate, realPodmanTest } from "./preflight.js";

const ready = await realPodmanGate();
const test = realPodmanTest(ready);

const image =
  "docker.io/library/redis@sha256:6b645a37f49b0546582468706b32e71a8b7fbb5ba4583d0f9e27a8004716b738";
const limits = { memGiB: 1, cpuPct: 100, pids: 64, timeoutS: 5, outputMaxBytes: 4096 };

async function withWorkspace(
  leaseId: string,
  run: (backend: LinuxContainerBackend, workspaceRoot: string) => Promise<void>,
): Promise<void> {
  const uid = getuid?.();
  const gid = getgid?.();
  if (uid === undefined || gid === undefined) throw new Error("Linux identity unavailable");
  const root = join(tmpdir(), "cell-podman-integration");
  const parent = join(root, "workspaces");
  const dependencyRoot = join(root, "dependencies");
  const backend = new LinuxContainerBackend({
    root,
    workspaceRoot: parent,
    dependencyRoot,
    podmanPath: "/usr/bin/podman",
    imageAllowlist: [image],
    envAllowlist: [],
    home: join(root, "podman", "home"),
    configHome: join(root, "podman", "config"),
    containersConfig: join(root, "podman", "containers.conf"),
    serviceUid: uid,
    serviceGid: gid,
    identityProvider: (): { uid: number; gid: number } => ({ uid, gid }),
  });
  const workspace = join(parent, leaseId);
  await mkdir(dependencyRoot, { recursive: true });
  await mkdir(join(workspace, "node_modules"), { recursive: true });
  try {
    await run(backend, workspace);
  } finally {
    await backend.removeWorkspaceTree(leaseId);
  }
}

async function exec(unit: IsolationUnit, execId: string, script: string): Promise<void> {
  const child = await unit.spawn({
    execId,
    argv: ["/bin/sh", "-c", script],
    cwd: ".",
    env: {},
    limits,
    signal: new AbortController().signal,
    stdin: new Blob([]).stream(),
  });
  const [, stderr, exit] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  expect(exit.rc, stderr).toBe(0);
}

// Kills: decoding directory names lossily, following an outside link, or including the dependency mount point.
test("real Podman inspects raw names and never follows workspace symlinks", async () => {
  const leaseId = "inspect-tree";
  await withWorkspace(leaseId, async (backend, workspaceRoot) => {
    const unit = await backend.createLease({ leaseId, workspaceRoot, kind: "terminal", limits });
    try {
      const applier = unit.workspaceApplier;
      const inspect = applier?.inspect?.bind(applier);
      if (inspect === undefined) throw new Error("Linux workspace inspector unavailable");
      await exec(
        unit,
        "make-tree",
        "mkdir dir && printf data > dir/file && ln -s /outside redirect",
      );
      const signal = new AbortController().signal;
      const entries = await inspect(signal);
      expect(entries.map(({ path }) => path).sort()).toEqual(["dir", "dir/file", "redirect"]);
      expect(entries.find(({ path }) => path === "redirect")).toMatchObject({
        type: "symlink",
        link: "/outside",
      });
      await exec(unit, "make-invalid", `touch "./$(printf '\\377')"`);
      expect(await inspect(signal).catch((error: unknown) => error)).toBeInstanceOf(SyncReject);
    } finally {
      await unit.cleanup();
    }
  });
}, 60_000);

// Kills: planning from the pre-exec manifest or missing stale denied files and out-of-workspace links.
test("LeaseRuntime automatically inspects the real workspace after exec", async () => {
  const leaseId = "inspect-runtime";
  await withWorkspace(leaseId, async (backend, workspaceRoot) => {
    let id = 0;
    const runtime = new LeaseRuntime({
      backend,
      leaseId,
      workspaceRoot,
      kind: "check",
      limits,
      leaseState: (): LeaseState => ({ state: "active", expiresAt: 1000 }),
      now: (): number => 0,
      nextId: (): string => `plan-${String(++id)}`,
      workspace: { origin: "fresh" },
      publish: (): ReturnType<WorkspacePublisher> => Promise.resolve({ commit: () => true }),
      allowedEnv: new Set(),
      isCredentialValue: (): boolean => false,
    });
    try {
      expect(await runtime.start()).toMatchObject({ ok: true });
      const initial = await runtime.syncPlan([]);
      expect(initial).toMatchObject({ ok: true, reply: { need: [], remove: [] } });
      if (!initial.ok) throw new Error("initial plan failed");
      expect(
        await runtime.syncApply({ planId: initial.reply.planId, bytes: 1024, entries: [] }),
      ).toMatchObject({ ok: true });
      expect(
        await runtime.exec({
          args: {
            execId: "populate",
            argv: [
              "/bin/sh",
              "-c",
              "printf data > kept && chmod 640 kept && touch -m -d @10.123 kept && printf stale > .env && mkdir generated && touch generated/stale && ln -s /outside redirect",
            ],
            cwd: ".",
            env: {},
            stdin: null,
            timeoutS: limits.timeoutS,
            outputMaxBytes: limits.outputMaxBytes,
          },
          stdout: () => undefined,
          stderr: () => undefined,
        }),
      ).toMatchObject({ ok: true, result: { rc: 0 } });
      expect(
        await runtime.syncPlan([
          {
            path: "kept",
            type: "file",
            size: 4,
            sha256: createHash("sha256").update("data").digest("hex"),
            mode: 0o640,
            mtime: 10_123,
          },
        ]),
      ).toMatchObject({
        ok: true,
        reply: { need: [], remove: [".env", "generated", "generated/stale", "redirect"] },
      });
    } finally {
      await runtime.terminate("released");
    }
  });
}, 60_000);
