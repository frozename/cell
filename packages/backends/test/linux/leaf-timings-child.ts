import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { cleanup, harness, limits } from "./harness.js";
import { PLACEMENT_WAIT } from "./invocation-fixture.js";

// Runs in a process of its own, because the backend reads CELL_LEAF_TIMINGS itself. It prints as
// JSON what reached a stderr writer installed after the backend was built.
const lines: string[] = [];
const leaseId = "late-writer";
const state = await harness({ delaySeconds: 1 });
const original = console.error;
console.error = (line: string): void => {
  lines.push(line);
};
try {
  const workspaceRoot = join(state.root, "workspaces", leaseId);
  await mkdir(workspaceRoot, { recursive: true });
  for (const flag of [PLACEMENT_WAIT, "empty-on-exit"]) await writeFile(join(state.root, flag), "");
  await state.backend.createLease({ leaseId, kind: "terminal", limits, workspaceRoot });
  await state.backend.spawnIn({
    leaseId,
    execId: "late-exec",
    argv: ["tool"],
    cwd: ".",
    env: {},
    stdin: null,
    limits: { ...limits, timeoutS: 30 },
    signal: new AbortController().signal,
  });
  await state.backend.stopInvocation(leaseId, "late-exec");
  await state.backend.releaseUnit(leaseId);
} finally {
  console.error = original;
  await cleanup(state.root);
}
await Bun.write(Bun.stdout, JSON.stringify(lines));
