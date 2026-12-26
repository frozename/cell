import type { LeaseRuntimeOptions, LeaseState } from "@cell/executor";

import { LeaseRuntime } from "@cell/executor";
import { mkdir, readFile, rm } from "node:fs/promises";
import { join } from "node:path";

import { type harness, limits } from "./harness.js";

export const leaseId = "failed-create";
const REMOVED = `rm\n--force\n--volumes\n--time\n0\ncell-${leaseId}\n`;

export type State = Awaited<ReturnType<typeof harness>>;

/** Removes the hook a test put before the fake engine. */
export async function repairEngine({ root }: State): Promise<void> {
  await rm(join(root, "podman-hook"));
}

export async function workspace({ root }: State): Promise<string> {
  const workspaceRoot = join(root, "workspaces", leaseId);
  await mkdir(workspaceRoot, { recursive: true });
  return workspaceRoot;
}

export async function removals(path: string): Promise<number> {
  return (await readFile(path, "utf8").catch(() => "")).split(REMOVED).length - 1;
}

export function runtime({ backend }: State, workspaceRoot: string): LeaseRuntime {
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
