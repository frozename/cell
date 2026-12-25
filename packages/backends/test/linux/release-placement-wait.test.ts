import { expect, test } from "bun:test";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

import type { CommandResult } from "#linux-backend";

import {
  argumentLogged,
  cleanup,
  harness,
  limits,
  rejectionReason,
  SLEEP_LONG_ENTERED,
  SLEEP_LONG_RELEASE,
} from "./harness.js";
import { PLACEMENT_HOLD, PLACEMENT_WAIT } from "./invocation-fixture.js";

const leaseId = "placement-wait";

// Kills: giving up a release before `podman rm` when the wait for a running placement write
// expires, or reporting that release as proven.
test.each(["terminal", "scratch"] as const)(
  "releasing a %s lease removes its container while a placement write is still running",
  async (kind) => {
    const state = await harness({ sleepLongGate: true });
    const { argvLog, backend, root } = state;
    let pending: Promise<CommandResult> | undefined;
    try {
      const workspaceRoot = join(root, "workspaces", leaseId);
      await mkdir(workspaceRoot, { recursive: true });
      const unit = await backend.createLease({ leaseId, kind, limits, workspaceRoot });
      await writeFile(join(root, PLACEMENT_WAIT), "");
      await writeFile(join(root, PLACEMENT_HOLD), "");
      pending = backend.spawnIn({
        leaseId,
        execId: "exec",
        argv: ["sleep-long"],
        cwd: ".",
        env: {},
        stdin: null,
        limits: { ...limits, timeoutS: 30 },
        signal: new AbortController().signal,
      });
      void pending.catch(() => undefined);
      await argumentLogged(argvLog, SLEEP_LONG_ENTERED);
      const removed = `rm\n--force\n--volumes\n--time\n0\ncell-${leaseId}\n`;
      expect(await rejectionReason(unit.cleanup())).toContain("placement did not settle");
      expect(await readFile(argvLog, "utf8")).toContain(removed);
      await rm(join(root, PLACEMENT_HOLD));
      expect(await rejectionReason(unit.cleanup())).toBe("resolved");
    } finally {
      await rm(join(root, PLACEMENT_HOLD), { force: true });
      await writeFile(join(root, SLEEP_LONG_RELEASE), "");
      await pending?.catch(() => undefined);
      await cleanup(root);
    }
  },
  20_000,
);
