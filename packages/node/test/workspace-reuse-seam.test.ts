import { expect, test } from "bun:test";

import {
  provisionWorkspace,
  type WorkspaceReuse,
} from "../src/node-service/workspace-provision.js";

const LEASE = { leaseId: "lease-1" } as const;

function provisionArgs(
  reuse: WorkspaceReuse,
  calls: string[],
  failMkdir = false,
): Parameters<typeof provisionWorkspace>[0] {
  return {
    createWorkspace: (id): Promise<string> => {
      calls.push(`mkdir:${id}`);
      return failMkdir
        ? Promise.reject(new Error("mkdir failed"))
        : Promise.resolve(`/workspace/${id}`);
    },
    setOwned: (id, owned): void => {
      calls.push(`owned:${id}:${String(owned)}`);
    },
    reuse,
  };
}

// Kills: dropping the ownership fence, reordering it around the mkdir, or reporting a non-fresh origin.
test("off mode fences ownership around one fresh mkdir", async () => {
  const calls: string[] = [];
  const provisioned = await provisionWorkspace(provisionArgs("off", calls), LEASE);
  expect(calls).toEqual(["owned:lease-1:false", "mkdir:lease-1", "owned:lease-1:true"]);
  expect(provisioned).toEqual({ workspaceRoot: "/workspace/lease-1", origin: "fresh" });
});

// Kills: claiming ownership or reporting success when the workspace mkdir fails.
test("a failed mkdir returns undefined with ownership still unclaimed", async () => {
  const calls: string[] = [];
  const provisioned = await provisionWorkspace(provisionArgs("off", calls, true), LEASE);
  expect(provisioned).toBeUndefined();
  expect(calls).toEqual(["owned:lease-1:false", "mkdir:lease-1"]);
});

// Kills: a reuse mode changing the provisioning calls or result before reuse lands.
test("revalidate-only and on provision exactly like off", async () => {
  const run = async (
    reuse: WorkspaceReuse,
  ): Promise<{
    calls: string[];
    provisioned: Awaited<ReturnType<typeof provisionWorkspace>>;
  }> => {
    const calls: string[] = [];
    return {
      calls,
      provisioned: await provisionWorkspace(provisionArgs(reuse, calls), LEASE),
    };
  };
  const off = await run("off");
  expect(await run("revalidate-only")).toEqual(off);
  expect(await run("on")).toEqual(off);
});
