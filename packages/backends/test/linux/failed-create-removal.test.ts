import type { LeaseRuntimeOptions, LeaseState } from "@cell/executor";

import { LeaseRuntime } from "@cell/executor";
import { expect, test } from "bun:test";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { cleanup, harness, limits, rejectionReason } from "./harness.js";

const leaseId = "failed-create";
const REMOVED = `rm\n--force\n--volumes\n--time\n0\ncell-${leaseId}\n`;

type State = Awaited<ReturnType<typeof harness>>;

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

async function repairEngine({ root }: State): Promise<void> {
  await rm(join(root, "podman-hook"));
}

async function workspace({ root }: State): Promise<string> {
  const workspaceRoot = join(root, "workspaces", leaseId);
  await mkdir(workspaceRoot, { recursive: true });
  return workspaceRoot;
}

async function removals(path: string): Promise<number> {
  return (await readFile(path, "utf8").catch(() => "")).split(REMOVED).length - 1;
}

function runtime({ backend }: State, workspaceRoot: string): LeaseRuntime {
  return new LeaseRuntime({
    backend,
    leaseId,
    kind: "check",
    limits,
    workspaceRoot,
    workspace: { origin: "fresh" },
    now: (): number => 0,
    leaseState: (): LeaseState => ({ state: "active", expiresAt: 10_000 }),
    nextId: (): string => "plan",
    publish: (): ReturnType<LeaseRuntimeOptions["publish"]> =>
      Promise.resolve({ commit: (): boolean => true }),
    allowedEnv: new Set<string>(),
    isCredentialValue: (): boolean => false,
  });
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
