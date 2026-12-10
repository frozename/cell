import type { DependencyPreparer, DependencyViews } from "@cell/executor";

import type { ContainerLifecycle } from "./container.js";
import type { DependencyCache } from "./dependency-cache.js";
import type { DependencyCommands } from "./dependency-helper-process.js";
import type { LeaseTeardown } from "./teardown.js";
import type { CreateUnitArgs } from "./types.js";

import { runDependencyHelper } from "./dependency-helper-process.js";
import { dependencyExit } from "./dependency-helper.js";

interface ExposureContext {
  readonly lifecycle: ContainerLifecycle;
  readonly teardown: LeaseTeardown;
  readonly suspended: Set<string>;
}

type Exposure = Pick<DependencyPreparer, "suspend" | "expose" | "currentViews">;

function sameView(current: DependencyViews | null, next: DependencyViews | null): boolean {
  if (current === null || next === null) return current === next;
  if (current.namespace !== next.namespace || current.cacheKey !== next.cacheKey) return false;
  const members = new Set(current.members);
  return (
    members.size === next.members.length && next.members.every((member) => members.has(member))
  );
}

export function dependencyExposure(
  ctx: ExposureContext,
  commands: DependencyCommands,
  cache: DependencyCache,
  args: CreateUnitArgs,
  workspace: string,
  assertOpen: () => void,
): Exposure {
  const { leaseId } = args;
  let mounted: DependencyViews | null = null;
  let bound: readonly string[] = [];
  const whileOpen = async (operation: () => Promise<void>): Promise<void> => {
    assertOpen();
    const state = { ran: false };
    await ctx.teardown.stop(leaseId, async () => {
      state.ran = true;
      assertOpen();
      ctx.lifecycle.assertDependencyLease(leaseId);
      await operation();
    });
    if (!state.ran) throw new Error("isolation lease is closed");
    assertOpen();
    ctx.lifecycle.assertDependencyLease(leaseId);
  };
  const detach = async (): Promise<void> => {
    if (!ctx.suspended.has(leaseId)) await ctx.lifecycle.detachDependencies(leaseId);
  };
  const mount = async (views: DependencyViews | null): Promise<void> => {
    if (!ctx.suspended.has(leaseId) && sameView(mounted, views)) return;
    await detach();
    try {
      const sources = views === null ? undefined : await cache.viewSources(views);
      const next = sources?.members.map(({ path }) => path) ?? [];
      const retained = new Set(next);
      const result = await runDependencyHelper(commands, "mountpoints", [workspace], {
        body: { remove: bound.filter((path) => !retained.has(path)), require: next },
      });
      if (result.code === dependencyExit.reject) throw new Error("dependency view target changed");
      if (result.code !== dependencyExit.ok) throw new Error("dependency mount points unavailable");
      await ctx.lifecycle.create(args, workspace, sources);
      await ctx.lifecycle.start(leaseId);
      mounted = views;
      bound = next;
      ctx.suspended.delete(leaseId);
    } catch (error) {
      ctx.lifecycle.retireDependencyLease(leaseId);
      const detail = error instanceof Error ? error.message : "dependency exposure failed";
      throw new Error(`slot must be retired: ${detail}`, { cause: error });
    }
  };
  return {
    suspend: async (): Promise<void> => {
      await whileOpen(detach);
    },
    expose: async (views): Promise<void> => {
      await whileOpen(async () => {
        await mount(views);
      });
    },
    currentViews: (): DependencyViews | null =>
      !ctx.lifecycle.hasDependencyLease(leaseId) || ctx.suspended.has(leaseId) ? null : mounted,
  };
}
