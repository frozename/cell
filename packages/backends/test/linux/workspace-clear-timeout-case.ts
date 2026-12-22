import { expect, test } from "bun:test";
import { mkdir, realpath } from "node:fs/promises";
import { join } from "node:path";

import { createHelperLauncher } from "#linux-backend";
import { isolatedBatch, workspaceApplier, WorkspaceBatchGate } from "#linux-workspace-applier";

import { cleanup, harness, limits } from "./harness.js";

// Kills: treating a post-commit marker-clear timeout as a failed publication or retiring its lease.
test("a clear timeout after commit leaves the lease usable", async () => {
  const state = await harness({
    workspaceSync: true,
    workspaceStagingTimeoutMs: 10_000,
  });
  try {
    const workspace = join(state.root, "workspaces", "lease");
    await mkdir(workspace);
    const unit = await state.backend.createLease({
      kind: "terminal",
      leaseId: "lease",
      limits,
      workspaceRoot: workspace,
    });
    let retired = false;
    const applier = workspaceApplier(
      isolatedBatch({
        leaseId: "lease",
        workspace: await realpath(workspace),
        launcher: createHelperLauncher(undefined, 2000),
        gate: new WorkspaceBatchGate(),
        assertAvailable: () => {
          if (retired) throw new Error("slot must be retired");
        },
        workloadProvenStopped: () => false,
        retire: () => {
          retired = true;
        },
        managedViews: () => [],
        command: (argv) => ({
          argv: [join(state.root, "bin", "podman"), "1", "2", "3", "4", ...argv],
          env: {},
        }),
        run: (request) =>
          Promise.resolve({
            code: 0,
            stdout: new Uint8Array(),
            stderr: new Uint8Array(),
            timedOut: request.argv.includes("clear"),
            outputLimitReached: false,
            streamsClosedByBound: false,
            cpuS: 0,
            peakRssKiB: 0,
          }),
        timeoutMs: 10_000,
        inspectionTimeoutMs: 60_000,
      }),
    );
    if (applier.applyBatch === undefined) throw new Error("missing transaction support");
    let committed = false;
    await applier.applyBatch(["old"], [], new AbortController().signal, () =>
      Promise.resolve({
        admit: () => true,
        commit: () => {
          committed = true;
          return Promise.resolve();
        },
      }),
    );
    expect(committed).toBe(true);
    expect(retired).toBe(false);
    expect(
      (
        await (
          await unit.spawn({
            execId: "exec",
            argv: ["tool"],
            cwd: ".",
            env: {},
            limits,
            signal: new AbortController().signal,
            stdin: new ReadableStream<Uint8Array>({
              start(controller): void {
                controller.close();
              },
            }),
          })
        ).exited
      ).rc,
    ).toBe(0);
    expect(await state.backend.hasUnfinishedWorkspacePublish("lease")).toBe(true);
  } finally {
    await cleanup(state.root);
  }
});
