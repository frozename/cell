import { WorkspaceQuotaBreach } from "@cell/executor";
import { expect, test } from "bun:test";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { type CommandRequest, type CommandResult, runPodmanProcess } from "#linux-backend";

import { cleanup, harness, image, limits } from "./harness.js";

// Kills: whole-unit cleanup dropping quota attribution before direct exec result collection.
test.each(["check", "build"] as const)(
  "direct %s exec keeps quota attribution through whole-unit cleanup",
  async (kind) => {
    const state = await harness({ workspaceSync: true });
    const leaseId = "direct-quota";
    try {
      await state.backend.createUnit({
        leaseId,
        kind,
        limits: { ...limits, diskGiB: 0.000001 },
        image,
      });
      await state.backend.startUnit(leaseId);
      await writeFile(join(state.root, "workspaces", leaseId, "grown"), "x".repeat(4096));
      const result = await state.backend
        .execUnit({
          leaseId,
          execId: "direct",
          argv: ["tool"],
          cwd: ".",
          env: {},
          stdin: null,
          limits,
          signal: new AbortController().signal,
        })
        .catch((error: unknown) => error);
      expect(result).toBeInstanceOf(WorkspaceQuotaBreach);
      expect((await readFile(state.argvLog, "utf8")).match(/\nstop\n/g)).toHaveLength(1);
    } finally {
      await cleanup(state.root);
    }
  },
);

// Kills: skipping the quota check when a lease spawn exits.
test("a lease spawn that leaves the workspace over its budget reports the breach", async () => {
  const state = await harness({ workspaceSync: true });
  const leaseId = "lease-quota";
  const workspaceRoot = join(state.root, "workspaces", leaseId);
  try {
    await mkdir(workspaceRoot, { recursive: true });
    const unit = await state.backend.createLease({
      leaseId,
      kind: "terminal",
      limits: { ...limits, diskGiB: 0.000001 },
      workspaceRoot,
    });
    await writeFile(join(workspaceRoot, "grown"), "x".repeat(4096));
    const child = await unit.spawn({
      execId: "lease",
      argv: ["tool"],
      cwd: ".",
      env: {},
      stdin: new ReadableStream({
        start(controller): void {
          controller.close();
        },
      }),
      limits,
      signal: new AbortController().signal,
    });
    expect(await child.exited.catch((error: unknown) => error)).toBeInstanceOf(
      WorkspaceQuotaBreach,
    );
  } finally {
    await cleanup(state.root);
  }
});

// Kills: reporting a breach measured for a lease generation that was replaced while the
// measurement ran, which charges the replacement lease for its predecessor's workspace.
test("a breach measured across a lease replacement is not reported", async () => {
  let armed = false;
  const measuring = Promise.withResolvers<undefined>();
  const resume = Promise.withResolvers<undefined>();
  const run = async (request: CommandRequest): Promise<CommandResult> => {
    const result = await runPodmanProcess(request);
    if (!armed || !request.argv.includes("measure-tree")) return result;
    armed = false;
    measuring.resolve(undefined);
    await resume.promise;
    return result;
  };
  const state = await harness({ workspaceSync: true, internals: { run } });
  const leaseId = "replaced-quota";
  const workspaceRoot = join(state.root, "workspaces", leaseId);
  const lease = { leaseId, kind: "terminal", limits: { ...limits, diskGiB: 0.000001 } } as const;
  try {
    await mkdir(workspaceRoot, { recursive: true });
    const unit = await state.backend.createLease({ ...lease, workspaceRoot });
    await writeFile(join(workspaceRoot, "grown"), "x".repeat(4096));
    armed = true;
    const child = await unit.spawn({
      execId: "replaced",
      argv: ["tool"],
      cwd: ".",
      env: {},
      stdin: new ReadableStream({
        start(controller): void {
          controller.close();
        },
      }),
      limits,
      signal: new AbortController().signal,
    });
    await measuring.promise;
    await state.backend.releaseUnit(leaseId);
    await mkdir(workspaceRoot, { recursive: true });
    await state.backend.createLease({ ...lease, workspaceRoot });
    resume.resolve(undefined);
    expect(await child.exited).toMatchObject({ rc: 0 });
  } finally {
    resume.resolve(undefined);
    await cleanup(state.root);
  }
});
