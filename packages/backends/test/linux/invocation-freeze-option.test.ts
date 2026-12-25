import { expect, test } from "bun:test";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

import {
  argumentLogged,
  cleanup,
  harness,
  limits,
  SLEEP_LONG_ENTERED,
  SLEEP_LONG_RELEASE,
} from "./harness.js";
import { PLACEMENT_WAIT } from "./invocation-fixture.js";

const leaseId = "invocation-freeze-option";
const args = {
  leaseId,
  execId: "stopped",
  argv: ["sleep-long"] as const,
  cwd: ".",
  env: {},
  stdin: null,
  limits: { ...limits, timeoutS: 30 },
  signal: new AbortController().signal,
};

type State = Awaited<ReturnType<typeof harness>>;

/** Stops one gated exec and returns every management command the backend ran. */
async function stopOne(state: State): Promise<string> {
  const workspaceRoot = join(state.root, "workspaces", leaseId);
  await mkdir(workspaceRoot, { recursive: true });
  await writeFile(join(state.root, PLACEMENT_WAIT), "");
  await state.backend.createLease({ leaseId, kind: "terminal", limits, workspaceRoot });
  const pending = state.backend.spawnIn(args).catch(() => undefined);
  try {
    await argumentLogged(state.argvLog, SLEEP_LONG_ENTERED);
    expect(await state.backend.stopInvocation(leaseId, args.execId)).toBe("proven");
  } finally {
    await writeFile(join(state.root, SLEEP_LONG_RELEASE), "");
    await pending;
  }
  return await readFile(state.argvLog, "utf8");
}

// Kills: a backend that runs the freeze-and-kill fallback without its opt-in.
test("a targeted stop never freezes the leaf by default", async () => {
  const state = await harness({ sleepLongGate: true });
  try {
    const log = await stopOne(state);
    expect(log).toContain("cgroup.kill");
    expect(log).not.toContain("cgroup.freeze");
  } finally {
    await cleanup(state.root);
  }
});

// Kills: a backend that drops the invocationFreezeKill option instead of passing it to the cgroup.
test("invocationFreezeKill gives a targeted stop the freeze-and-kill fallback", async () => {
  const state = await harness({
    sleepLongGate: true,
    dependencyOptions: { invocationFreezeKill: true },
  });
  try {
    const log = await stopOne(state);
    expect(log).toContain("cgroup.freeze");
  } finally {
    await cleanup(state.root);
  }
});
