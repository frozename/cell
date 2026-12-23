import { WorkspaceQuotaBreach } from "@cell/executor";
import { expect, test } from "bun:test";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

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
