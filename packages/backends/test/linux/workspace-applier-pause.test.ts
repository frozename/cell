import type {
  ArchiveEntry,
  IsolationLeaseOptions,
  IsolationUnit,
  WorkspaceApplier,
} from "@cell/executor";

import { expect, test } from "bun:test";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

import {
  argumentLogged,
  cleanup,
  FAKE_LOG_TEST_TIMEOUT_MS,
  harness,
  limits,
  rejectionReason,
  SLEEP_LONG_ENTERED,
  SLEEP_LONG_RELEASE,
} from "./harness.js";

type HarnessState = Awaited<ReturnType<typeof harness>>;
type PauseFixture = HarnessState & {
  readonly workspace: string;
  readonly parent: string;
  readonly unit: IsolationUnit;
  readonly applier: WorkspaceApplier;
};

async function fixture(
  kind: IsolationLeaseOptions["kind"],
  holdSleepLong = false,
): Promise<PauseFixture> {
  const state = await harness({
    workspaceSync: true,
    ...(holdSleepLong ? { sleepLongGate: true } : {}),
  });
  const parent = join(state.root, "workspaces");
  const workspace = join(parent, "sync");
  try {
    await mkdir(workspace);
    const unit = await state.backend.createLease({
      kind,
      leaseId: "sync",
      limits: { ...limits, timeoutS: 5 },
      workspaceRoot: workspace,
    });
    if (unit.workspaceApplier === undefined)
      throw new Error("Linux lease did not expose a workspace applier");
    return { ...state, workspace, parent, unit, applier: unit.workspaceApplier };
  } catch (error) {
    await cleanup(state.root);
    throw error;
  }
}

function file(path: string, contents = "abc"): ArchiveEntry {
  const data = new TextEncoder().encode(contents);
  return {
    path,
    data,
    size: data.length,
    mode: 0o640,
    sparse: false,
    type: "file",
    mtime: "10.1239",
  };
}

type SyncVerb = "pause" | "unpause" | "unshare";

function spawnCounts(log: string): Record<SyncVerb, number> {
  const counts: Record<SyncVerb, number> = { pause: 0, unpause: 0, unshare: 0 };
  for (const line of log.split("\n")) {
    if (line === "pause" || line === "unpause" || line === "unshare") counts[line] += 1;
  }
  return counts;
}

async function verbsFor(
  argvLog: string,
  apply: () => Promise<void>,
): Promise<Record<SyncVerb, number>> {
  await writeFile(argvLog, "");
  await apply();
  return spawnCounts(await readFile(argvLog, "utf8"));
}

async function applyOne(applier: WorkspaceApplier, path: string): Promise<void> {
  if (applier.applyBatch === undefined) throw new Error("missing transaction support");
  await applier.applyBatch([], [file(path)], new AbortController().signal, () =>
    Promise.resolve({
      admit: () => true,
      commit: () => Promise.resolve(),
    }),
  );
}

function spawnOptions(
  execId: string,
  argv: readonly [string, ...string[]],
): Parameters<IsolationUnit["spawn"]>[0] {
  return {
    execId,
    argv,
    cwd: ".",
    env: {},
    limits: { ...limits, timeoutS: 5 },
    signal: new AbortController().signal,
    stdin: new ReadableStream<Uint8Array>({
      start(controller): void {
        controller.close();
      },
    }),
  };
}

async function spawnLease(unit: IsolationUnit, execId: string): Promise<void> {
  const child = await unit.spawn(spawnOptions(execId, ["tool"]));
  expect((await child.exited).rc).toBe(0);
}

// Kills: skipping the pause for a terminal or scratch unit, or keeping it for a clean check or build unit.
test.each([
  ["check", 0],
  ["build", 0],
  ["terminal", 1],
  ["scratch", 1],
] as const)("sync apply podman spawn counts for a clean %s unit", async (kind, pauses) => {
  const state = await fixture(kind);
  try {
    expect(
      await verbsFor(state.argvLog, async () => {
        await applyOne(state.applier, "new");
      }),
    ).toEqual({ pause: pauses, unpause: pauses, unshare: 2 });
    expect(await readFile(join(state.workspace, "new"), "utf8")).toBe("abc");
  } finally {
    await cleanup(state.root);
  }
});

// Kills: letting a whole-unit apply mutate while an exec is already inside the unit.
test(
  "an in-flight whole-unit exec refuses apply before either pause decision",
  async () => {
    const state = await fixture("check", true);
    const running = state.unit.spawn(spawnOptions("running", ["sleep-long"]));
    try {
      try {
        await argumentLogged(state.argvLog, SLEEP_LONG_ENTERED);
        await writeFile(state.argvLog, "");
        expect(await rejectionReason(applyOne(state.applier, "during-exec"))).toContain(
          "invocation",
        );
        expect(spawnCounts(await readFile(state.argvLog, "utf8"))).toEqual({
          pause: 0,
          unpause: 0,
          unshare: 0,
        });
      } finally {
        await writeFile(join(state.root, SLEEP_LONG_RELEASE), "");
      }
      const child = await running;
      expect((await child.exited).rc).toBe(0);
      await state.unit.kill();
    } finally {
      await cleanup(state.root);
    }
  },
  FAKE_LOG_TEST_TIMEOUT_MS,
);

// Kills: treating the podman client exit of a whole-unit exec as proof that its reap stopped the unit.
test("a collected whole-unit exec keeps the pause until its reap is proven", async () => {
  const state = await fixture("check");
  try {
    await spawnLease(state.unit, "unreaped");
    expect(
      await verbsFor(state.argvLog, async () => {
        await applyOne(state.applier, "before-reap-proof");
      }),
    ).toEqual({ pause: 1, unpause: 1, unshare: 2 });
    await state.unit.kill();
    expect(
      await verbsFor(state.argvLog, async () => {
        await applyOne(state.applier, "after-reap-proof");
      }),
    ).toEqual({ pause: 0, unpause: 0, unshare: 2 });
  } finally {
    await cleanup(state.root);
  }
});

// Kills: treating foreground exit in a terminal or scratch unit as proof that no background work remains.
test.each(["terminal", "scratch"] as const)(
  "a foreground-exited %s exec keeps the pause",
  async (kind) => {
    const state = await fixture(kind);
    try {
      await spawnLease(state.unit, "foreground-exited");
      expect(
        await verbsFor(state.argvLog, async () => {
          await applyOne(state.applier, "after-foreground-exit");
        }),
      ).toEqual({ pause: 1, unpause: 1, unshare: 2 });
    } finally {
      await cleanup(state.root);
    }
  },
);
