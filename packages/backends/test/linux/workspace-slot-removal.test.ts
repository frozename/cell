import { isMoveUnsettled } from "@cell/executor";
import { expect, spyOn, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { kill } from "node:process";

import { LinuxContainerBackend } from "#linux-backend";
import { type MoveRunner, runMoveProcess } from "#linux-workspace-move-process";

import { fixtureOptions } from "./dependency-fixtures.js";
import { cleanup, harness, image, limits, rejectionReason } from "./harness.js";

const slots = ["slot-0", "slot-1"];
const outOfUse = "workspace slot is out of use because its workspace helper may still run";
const logged = `Workspace slot slot-0 skipped: ${outOfUse}`;

type State = Awaited<ReturnType<typeof harness>>;

interface Slotted {
  readonly state: State;
  /** Runs the next tree helper in place of the real runner. */
  readonly next: MoveRunner[];
  readonly path: (slot: string) => string;
  /** What the service logged since the pool was made. */
  readonly lines: () => unknown[];
  readonly clean: () => Promise<void>;
}

async function slotted(settings: Parameters<typeof harness>[0] = {}): Promise<Slotted> {
  const next: MoveRunner[] = [];
  const state = await harness({
    workspaceSlots: slots,
    workspaceSync: true,
    internals: { runMove: (request) => (next.shift() ?? runMoveProcess)(request) },
    ...settings,
  });
  for (const slot of slots) await mkdir(join(state.root, "workspaces", slot), { recursive: true });
  const log = spyOn(console, "error").mockImplementation(() => undefined);
  return {
    state,
    next,
    path: (slot) => join(state.root, "workspaces", slot, "workspace"),
    lines: () => log.mock.calls.map(([line]) => line as unknown),
    clean: async (): Promise<void> => {
      log.mockRestore();
      await cleanup(state.root);
    },
  };
}

async function bindings({ root }: State): Promise<unknown> {
  return JSON.parse(
    await readFile(join(root, "workspaces", ".cell-slots", "bindings.json"), "utf8"),
  );
}

/** A backend over the same directories, as after a restart. */
function restarted({ root }: State): LinuxContainerBackend {
  return new LinuxContainerBackend({ ...fixtureOptions(root), workspaceSlots: slots });
}

// Kills: giving a slot to another lease once a retried removal succeeded, while the helper of the
// first removal may still run and remove what that lease made; or refusing any other slot with it.
test("a slot whose removal could not be confirmed stays out of use after a later one succeeds", async () => {
  const { state, next, path, lines, clean } = await slotted();
  try {
    const { backend } = state;
    await backend.createWorkspace("lease-a", "slot-0");
    let late: Parameters<MoveRunner>[0] | undefined;
    next.push((request) => {
      late = request;
      return Promise.resolve({ kind: "unconfirmed" });
    });
    const failure: unknown = await backend.removeWorkspaceTree("lease-a").catch((e: unknown) => e);
    expect(isMoveUnsettled(failure)).toBe(true);
    expect(lines()).toEqual([logged]);
    expect(await bindings(state)).toMatchObject({ bindings: { "lease-a": "slot-0" } });

    await backend.removeWorkspaceTree("lease-a");
    expect(existsSync(path("slot-0"))).toBe(false);
    expect(await bindings(state)).toMatchObject({ bindings: {} });
    expect(await rejectionReason(backend.createWorkspace("lease-b", "slot-0"))).toContain(outOfUse);
    expect(await backend.createWorkspace("lease-b")).toBe(path("slot-1"));
    expect(await rejectionReason(backend.createWorkspace("lease-c"))).toContain(outOfUse);
    await writeFile(join(path("slot-1"), "keep"), "kept");
    if (late === undefined) throw new Error("no removal was requested");
    expect(await runMoveProcess(late)).toMatchObject({ kind: "exited", code: 0 });
    expect(await readFile(join(path("slot-1"), "keep"), "utf8")).toBe("kept");

    expect(await restarted(state).createWorkspace("lease-c", "slot-0")).toBe(path("slot-0"));
  } finally {
    await clean();
  }
});

// Kills: leaving a process of a removal helper running past its deadline, or taking its slot out of
// use although every process was seen to end.
test("a removal past its deadline is stopped with every process of its helper", async () => {
  // Only the removal meant to be stopped runs under the short deadline; the follow-up removal
  // gets one a cold helper start on a loaded runner fits inside.
  let deadlineMs: number | undefined;
  const { state, path, lines, clean } = await slotted({
    internals: {
      runMove: (request) =>
        runMoveProcess({ ...request, timeoutMs: deadlineMs ?? request.timeoutMs }),
    },
    workspaceGcTimeoutMs: 300,
  });
  try {
    const { backend, root } = state;
    await backend.createWorkspace("lease-a", "slot-0");
    const pid = join(root, "helper.pid");
    const hook = join(root, "podman-hook");
    await writeFile(
      hook,
      `case "$*" in *workspace-helper.ts\\ remove-tree\\ *)
        /bin/sleep 60 & /usr/bin/printf '%s' "$!" > '${pid}'; wait ;;
      esac\n`,
    );
    expect(await rejectionReason(backend.removeWorkspaceTree("lease-a"))).toContain(
      "Podman workspace removal did not finish; its helper was stopped",
    );
    const helper = Number(await readFile(pid, "utf8"));
    expect(helper).toBeGreaterThan(1);
    expect(() => kill(helper, 0)).toThrow();
    expect(lines()).toEqual([]);
    // A helper on a loaded runner can start slower than the stopped removal's deadline.
    deadlineMs = 30_000;
    await writeFile(
      hook,
      `case "$*" in *workspace-helper.ts\\ remove-tree\\ *) /bin/sleep 1 ;; esac\n`,
    );
    await backend.removeWorkspaceTree("lease-a");
    expect(await backend.createWorkspace("lease-b", "slot-0")).toBe(path("slot-0"));
  } finally {
    await clean();
  }
});

// Kills: reusing a slot whose workspace a quarantine helper may still move away.
test("a slot whose quarantine could not be confirmed stays out of use", async () => {
  const { state, next, path, lines, clean } = await slotted();
  try {
    const { backend } = state;
    await backend.createWorkspace("lease-a", "slot-0");
    next.push(() => Promise.resolve({ kind: "unconfirmed" }));
    expect(await rejectionReason(backend.quarantineWorkspaceTree("lease-a"))).toContain(
      "could not be confirmed",
    );
    expect(lines()).toEqual([logged]);
    await backend.removeWorkspaceTree("lease-a");
    expect(await backend.createWorkspace("lease-b")).toBe(path("slot-1"));
    expect(await rejectionReason(backend.createWorkspace("lease-c", "slot-0"))).toContain(outOfUse);
  } finally {
    await clean();
  }
});

// Kills: handing the slot on through its own lease, by adoption or by a repeated create.
test("a slot out of use is refused to an adopter and to its own lease", async () => {
  const { state, next, path, clean } = await slotted();
  try {
    const { backend } = state;
    await backend.createWorkspace("lease-a", "slot-0");
    next.push(() => Promise.resolve({ kind: "unconfirmed" }));
    await rejectionReason(backend.removeWorkspaceTree("lease-a"));
    expect(await rejectionReason(backend.adoptWorkspaceTree("lease-a", "lease-b"))).toContain(
      outOfUse,
    );
    expect(await rejectionReason(backend.createWorkspace("lease-a"))).toContain(outOfUse);
    expect(existsSync(path("slot-0"))).toBe(true);
    expect(await bindings(state)).toMatchObject({ bindings: { "lease-a": "slot-0" } });
  } finally {
    await clean();
  }
});

// Kills: releasing the slot of a failed direct creation although its discard may still run, or not
// taking the slot out of use when a later removal succeeds.
test("a failed direct creation keeps its slot out of use while its discard may still run", async () => {
  const { state, next, path, lines, clean } = await slotted({ createConflict: true });
  try {
    const { backend } = state;
    next.push(() => Promise.resolve({ kind: "unconfirmed" }));
    const unit = { leaseId: "unit-a", kind: "check", limits, image } as const;
    expect(await rejectionReason(backend.createUnit(unit))).toContain("name conflict");
    expect(next).toEqual([]);
    expect(lines()).toContain(logged);
    expect(await bindings(state)).toMatchObject({ bindings: { "unit-a": "slot-0" } });
    await backend.removeWorkspaceTree("unit-a");
    expect(await backend.createWorkspace("lease-b")).toBe(path("slot-1"));
    expect(await rejectionReason(backend.createWorkspace("lease-c", "slot-0"))).toContain(outOfUse);
  } finally {
    await clean();
  }
});
