import { WorkspaceQuotaBreach } from "@cell/executor";
import { expect, test } from "bun:test";
import { readFile, writeFile } from "node:fs/promises";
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
