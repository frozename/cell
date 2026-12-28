import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, readFile, rm, rmdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { LinuxContainerBackend } from "#linux-backend";

import { fixtureOptions } from "./dependency-fixtures.js";
import { cleanup, harness, limits, rejectionReason } from "./harness.js";

const slots = ["slot-0", "slot-1"];
type State = Awaited<ReturnType<typeof harness>>;

interface Crashed {
  readonly state: State;
  /** The backend after the restart. */
  readonly backend: LinuxContainerBackend;
  readonly workspace: string;
  /** Answers `podman ps` with this shell command. */
  readonly listing: (command: string) => Promise<void>;
  readonly bound: () => Promise<unknown>;
}

/** The node stopped once `lease-a` had slot-0 and an empty workspace, and started again. */
async function crashed(): Promise<Crashed> {
  const state = await harness({ workspaceSlots: slots, workspaceSync: true });
  const { root } = state;
  for (const slot of slots) await mkdir(join(root, "workspaces", slot), { recursive: true });
  const workspace = await state.backend.createWorkspace("lease-a", "slot-0");
  const listing = async (command: string): Promise<void> => {
    await writeFile(join(root, "podman-hook"), `if [ "$5" = ps ]; then ${command}; fi\n`);
  };
  await listing("echo '[]'; exit 0");
  return {
    state,
    workspace,
    listing,
    backend: new LinuxContainerBackend({ ...fixtureOptions(root), workspaceSlots: slots }),
    bound: async (): Promise<unknown> => {
      const path = join(root, "workspaces", ".cell-slots", "bindings.json");
      const record: unknown = JSON.parse(await readFile(path, "utf8"));
      return record;
    },
  };
}

const kept = { bindings: { "lease-a": "slot-0" } };

// Kills: leaving a slot bound for ever to a lease that ended before it used the slot.
test.each(["an empty workspace", "no workspace directory"])(
  "a slot bound just before a crash with %s is freed",
  async (left) => {
    const { state, backend, workspace, bound } = await crashed();
    try {
      if (left === "no workspace directory") await rmdir(workspace);
      expect(await backend.reclaimUnusedWorkspace("lease-a")).toBe(true);
      expect(await bound()).toMatchObject({ bindings: {} });
      expect(existsSync(workspace)).toBe(false);
      expect(await backend.reclaimUnusedWorkspace("lease-a")).toBe(true);
      expect(await backend.createWorkspace("lease-b", "slot-0")).toBe(workspace);
    } finally {
      await cleanup(state.root);
    }
  },
);

// Kills: freeing a slot whose workspace holds anything, or removing what it holds.
test("a slot whose workspace is not empty is kept with its content", async () => {
  const { state, backend, workspace, bound } = await crashed();
  try {
    await writeFile(join(workspace, ".hidden"), "kept");
    expect(await rejectionReason(backend.reclaimUnusedWorkspace("lease-a"))).toContain(
      "workspace of an unused slot is not empty",
    );
    expect(await readFile(join(workspace, ".hidden"), "utf8")).toBe("kept");
    expect(await bound()).toMatchObject(kept);
  } finally {
    await cleanup(state.root);
  }
});

// Kills: freeing a slot while a container of the lease is listed in any state, or when the listing
// gives no answer.
test.each([
  ["a unit of the lease is listed", `echo '[{"Names":["cell-lease-a"]}]'; exit 0`],
  ["a fetch unit of the lease is listed", `echo '[{"Names":["cell.fetch-lease-a"]}]'; exit 0`],
  ["the listing fails", "exit 125"],
])("a slot is kept when %s", async (_name, answer) => {
  const { state, backend, workspace, listing, bound } = await crashed();
  try {
    await listing(answer);
    expect(await rejectionReason(backend.reclaimUnusedWorkspace("lease-a"))).not.toBe("resolved");
    expect(existsSync(workspace)).toBe(true);
    expect(await bound()).toMatchObject(kept);
    await listing(`echo '[{"Names":["cell-lease-b"]}]'; exit 0`);
    expect(await backend.reclaimUnusedWorkspace("lease-a")).toBe(true);
  } finally {
    await cleanup(state.root);
  }
});

// Kills: freeing the slot of a lease this process has registered, although no container is listed.
test("a slot is kept while this process has the lease registered", async () => {
  const { state, workspace, bound } = await crashed();
  try {
    await state.backend.createLease({
      leaseId: "lease-a",
      kind: "check",
      limits,
      workspaceRoot: workspace,
    });
    expect(await rejectionReason(state.backend.reclaimUnusedWorkspace("lease-a"))).toContain(
      "a unit may still use the workspace slot",
    );
    expect(await bound()).toMatchObject(kept);
  } finally {
    await cleanup(state.root);
  }
});

// Kills: freeing a slot whose lease still has a tree parked under quarantine.
test("a slot is kept while a tree of its lease is under quarantine", async () => {
  const { state, backend, bound } = await crashed();
  try {
    const parked = join(state.root, "workspaces", ".quarantine", "lease-a");
    await mkdir(parked, { recursive: true });
    expect(await rejectionReason(backend.reclaimUnusedWorkspace("lease-a"))).toContain(
      "lease has a quarantined tree",
    );
    expect(await bound()).toMatchObject(kept);
    await rm(parked, { recursive: true });
    expect(await backend.reclaimUnusedWorkspace("lease-a")).toBe(true);
  } finally {
    await cleanup(state.root);
  }
});

// Kills: listing units for a lease that has no slot, or claiming to know about a plain layout.
test("a lease without a slot launches nothing, and a plain layout gives no answer", async () => {
  const { state, backend } = await crashed();
  try {
    expect(await backend.reclaimUnusedWorkspace("never-bound")).toBe(true);
    expect(existsSync(state.argvLog)).toBe(false);
    const plain = new LinuxContainerBackend(fixtureOptions(state.root));
    expect(await plain.reclaimUnusedWorkspace("lease-a")).toBe(false);
  } finally {
    await cleanup(state.root);
  }
});
