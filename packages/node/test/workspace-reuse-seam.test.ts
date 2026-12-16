import { expect, test } from "bun:test";

import { createNodeService } from "../src/index.js";
import {
  parseWorkspaceReuse,
  provisionWorkspace,
  type WorkspaceReuse,
} from "../src/node-service/workspace-provision.js";
import { temporaryDatabase } from "./fixtures.js";
import { configure, lease } from "./node-service-fixture.js";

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

// Kills: a reuse mode changing the provisioning calls or result when no donor or
// capability exists: unsupported is always the fenced fresh mkdir.
test("revalidate-only and on provision exactly like off without donor or capability", async () => {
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

// Kills: defaulting an unset reuse mode to anything but off, or rewriting a valid mode.
test("parseWorkspaceReuse defaults to off and returns valid modes", () => {
  expect(parseWorkspaceReuse(undefined)).toBe("off");
  expect(parseWorkspaceReuse("off")).toBe("off");
  expect(parseWorkspaceReuse("revalidate-only")).toBe("revalidate-only");
  expect(parseWorkspaceReuse("on")).toBe("on");
});

// Kills: accepting a misspelled, non-string, empty or differently-cased reuse mode.
test("parseWorkspaceReuse rejects invalid modes", () => {
  for (const value of ["bogus", true, 1, null, "", "ON"]) {
    expect(() => parseWorkspaceReuse(value)).toThrow(TypeError);
  }
});

// Kills: constructing a node service around an invalid workspaceReuse value.
test("createNodeService rejects an invalid workspaceReuse", async () => {
  using db = temporaryDatabase();
  const { deps } = configure(db.path);
  const failure: unknown = await createNodeService({
    ...deps,
    workspaceReuse: "bogus" as never,
  }).catch((error: unknown) => error);
  expect(failure).toBeInstanceOf(TypeError);
  expect(failure).toHaveProperty("message", "Invalid workspace reuse mode");
});

// Kills: the reuse flag changing the fresh workspace root or the root createLease receives.
test("acquire provisions the same fresh workspace with reuse on", async () => {
  for (const reuse of [undefined, "on"] as const) {
    using db = temporaryDatabase();
    const config = configure(db.path);
    const service = await createNodeService({
      ...config.deps,
      ...(reuse === undefined ? {} : { workspaceReuse: reuse }),
    });
    try {
      const granted = await lease(service, config);
      expect(config.controls.workspaces.has(granted.leaseId)).toBe(true);
      expect(config.controls.roots).toEqual([`/workspace/${granted.leaseId}`]);
    } finally {
      await service.close();
    }
  }
});
