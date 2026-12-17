import type { ExecOptions, IsolationUnit } from "@cell/executor";

import { runStructuredExec } from "@cell/executor";
import { expect, test } from "bun:test";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

import type { SlotProjectAttrs, SlotProjectQuota, StorageProber } from "#linux-backend";

import { cleanup, harness, limits } from "./harness.js";

/** A prober reporting one slot's quota; the storage-isolation axes stay on one filesystem. */
function slotProber(quota: SlotProjectQuota | undefined): StorageProber {
  return {
    device: (): Promise<bigint> => Promise.resolve(1n),
    projectQuotaActive: (): Promise<boolean> => Promise.resolve(true),
    // The fake simulates a correctly provisioned slot: its directory carries the project the
    // pool persists for it, with the inherit flag set.
    slotProjectAttrs: (_directory, project): Promise<SlotProjectAttrs> =>
      Promise.resolve({ projectId: project, projectInherit: true }),
    slotQuota: (): Promise<SlotProjectQuota | undefined> => Promise.resolve(quota),
  };
}

async function execLease(
  unit: IsolationUnit,
): Promise<Awaited<ReturnType<typeof runStructuredExec>>> {
  const options: ExecOptions = {
    unit,
    kind: "terminal",
    limits,
    args: {
      execId: "slack-invocation",
      argv: ["tool"],
      cwd: ".",
      env: {},
      stdin: null,
      timeoutS: 1,
      outputMaxBytes: 16,
    },
    allowedEnv: new Set(),
    isCredentialValue: () => false,
    signal: new AbortController().signal,
    stdout: (): void => undefined,
    stderr: (): void => undefined,
  };
  return await runStructuredExec(options);
}

// Kills: the write-reservation widening applied on XFS only, so a workload stopped short of the
// hard limit within the reservation slack by a filesystem the reader does not flag — ext4 with
// large folios fails a whole folio chunk with EDQUOT, and a 64 KiB-page kernel stops more than
// three blocks short — reports its own error text instead of quota. The widening is unconditional.
// The margin here, 4 MiB, is also what kills a slack reduced to 1 MiB: the window must reach
// past it.
test("a workload stopped short of the limit within the write-reservation slack is reported as quota", async () => {
  const state = await harness({
    workspaceSlots: [{ name: "slot-0", project: 101 }],
    workspaceSync: true,
    internals: {
      storageProber: slotProber({
        hardBytes: 64 * 1024 * 1024,
        hardInodes: 4096,
        blockBytes: 4096,
      }),
    },
  });
  try {
    await mkdir(join(state.root, "workspaces", "slot-0"), { recursive: true });
    const workspace = await state.backend.createWorkspace("lease-a", "slot-0");
    const unit = await state.backend.createLease({
      leaseId: "lease-a",
      kind: "terminal",
      limits,
      workspaceRoot: workspace,
    });
    // Stands in for the kernel refusing a whole buffered write whose delalloc reservation
    // failed: the walk stops 4 MiB below the hard limit, far outside the three-block window a
    // per-page reservation needs, and the reader flags no filesystem here at all.
    await writeFile(join(state.root, "workspaces", "tree-stats"), "d 8:1 2 8\nf 8:2 1 122872\n");
    await writeFile(join(state.root, "exec-fail"), "");
    const result = await execLease(unit);
    expect(result.ok).toBe(false);
    expect(result.ok ? undefined : result.error.code).toBe("quota");
  } finally {
    await cleanup(state.root);
  }
});

// Kills: the write-reservation slack widened past its documented bound — multiplied by 16, the
// cap it carries no longer holds — so an ordinary failure just beyond the true slack is reported
// as quota. On this 64 MiB slot the slack is the one-eighth cap, 8 MiB, and the walk fails 9 MiB
// below the limit: one megabyte past the window's floor.
test("an ordinary failure beyond the write-reservation slack is not reported as quota", async () => {
  const state = await harness({
    workspaceSlots: [{ name: "slot-0", project: 101 }],
    workspaceSync: true,
    internals: {
      storageProber: slotProber({
        hardBytes: 64 * 1024 * 1024,
        hardInodes: 4096,
        blockBytes: 4096,
      }),
    },
  });
  try {
    await mkdir(join(state.root, "workspaces", "slot-0"), { recursive: true });
    const workspace = await state.backend.createWorkspace("lease-a", "slot-0");
    const unit = await state.backend.createLease({
      leaseId: "lease-a",
      kind: "terminal",
      limits,
      workspaceRoot: workspace,
    });
    // The workload fails on its own 9 MiB below the hard limit: past the window's floor even
    // with the full reservation slack counted, so only a slack widened past the documented
    // bound would classify this as quota.
    await writeFile(join(state.root, "workspaces", "tree-stats"), "d 8:1 2 8\nf 8:2 1 112632\n");
    await writeFile(join(state.root, "exec-fail"), "");
    const result = await execLease(unit);
    expect(result.ok).toBe(true);
    expect(result.ok ? result.result.rc : undefined).toBe(1);
  } finally {
    await cleanup(state.root);
  }
});

// Kills: the page-derived reservation bound — 1024 pages of the largest supported page size —
// widened by a factor, so a slot larger than eight times the bound grows a slack past the bound.
// On this 1 GiB slot the bound, not the one-eighth cap, is what carries the slack: 64 MiB, and
// the walk fails 96 MiB below the limit.
test("an ordinary failure beyond the page-derived reservation bound is not reported as quota", async () => {
  const state = await harness({
    workspaceSlots: [{ name: "slot-0", project: 101 }],
    workspaceSync: true,
    internals: {
      storageProber: slotProber({ hardBytes: 1024 ** 3, hardInodes: 4096, blockBytes: 4096 }),
    },
  });
  try {
    await mkdir(join(state.root, "workspaces", "slot-0"), { recursive: true });
    const workspace = await state.backend.createWorkspace("lease-a", "slot-0");
    const unit = await state.backend.createLease({
      leaseId: "lease-a",
      kind: "terminal",
      limits,
      workspaceRoot: workspace,
    });
    // The workload fails on its own 96 MiB below the hard limit: well past the 64 MiB bound the
    // slack derives from, so only a bound widened past the page-size ceiling would classify
    // this as quota.
    await writeFile(join(state.root, "workspaces", "tree-stats"), "d 8:1 2 8\nf 8:2 1 1900536\n");
    await writeFile(join(state.root, "exec-fail"), "");
    const result = await execLease(unit);
    expect(result.ok).toBe(true);
    expect(result.ok ? result.result.rc : undefined).toBe(1);
  } finally {
    await cleanup(state.root);
  }
});
