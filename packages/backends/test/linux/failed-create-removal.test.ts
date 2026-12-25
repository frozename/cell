import { expect, test } from "bun:test";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

import {
  leaseId,
  removals,
  repairEngine,
  runtime,
  type State,
  workspace,
} from "./failed-create-fixture.js";
import { cleanup, harness, rejectionReason } from "./harness.js";

/** Makes `podman start` and `podman rm` fail until the hook is removed. */
async function breakEngine({ root }: State): Promise<void> {
  await writeFile(
    join(root, "podman-hook"),
    `case "$5" in start|rm)
      /usr/bin/printf '%s\\n' "$@" >> '${root}/refused'
      exit 125 ;;
    esac\n`,
  );
}

// Kills: a creation whose start and removal both failed leaving its container without a way to
// ask for the removal again, or repeating that removal once it is proven.
test("termination removes the container a failed creation left behind", async () => {
  const state = await harness({ workspaceSync: true });
  try {
    const lease = runtime(state, await workspace(state));
    await breakEngine(state);
    expect(await lease.start()).toMatchObject({ ok: false });
    const refused = join(state.root, "refused");
    expect(await removals(refused)).toBe(1);
    await lease.terminate("released");
    expect(await removals(refused)).toBe(2);
    expect(lease.isCleanupUnproven()).toBe(true);
    await repairEngine(state);
    await lease.terminate("released");
    expect(await removals(state.argvLog)).toBe(1);
    expect(await readFile(state.argvLog, "utf8")).toContain("volume\nremove\n");
    expect(lease.isCleanupUnproven()).toBe(false);
    expect(lease.isRetired()).toBe(true);
    await lease.terminate("released");
    expect(await removals(state.argvLog)).toBe(1);
  } finally {
    await cleanup(state.root);
  }
});

// Kills: a failed creation's removal that runs again by name after another caller has released the
// lease, or one that stays unproven although that release removed the unit.
test("a failed creation's removal leaves a released lease alone", async () => {
  const state = await harness({ workspaceSync: true });
  try {
    const lease = runtime(state, await workspace(state));
    await breakEngine(state);
    await lease.start();
    await repairEngine(state);
    expect(await rejectionReason(state.backend.releaseUnit(leaseId))).toBe("resolved");
    expect(await removals(state.argvLog)).toBe(1);
    await lease.terminate("released");
    expect(await removals(state.argvLog)).toBe(1);
    expect(lease.isCleanupUnproven()).toBe(false);
  } finally {
    await cleanup(state.root);
  }
});
