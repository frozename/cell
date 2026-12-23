import type { CommandRequest, CommandResult } from "./process.js";
import type { UncreatedLeases } from "./uncreated-leases.js";

import { leaseIdFromFetchUnitName, leaseIdFromUnitName } from "./validation.js";

function inventoryNames(row: unknown): readonly unknown[] {
  if (
    typeof row !== "object" ||
    row === null ||
    !("Names" in row) ||
    !Array.isArray(row.Names) ||
    row.Names.length === 0
  )
    throw new Error("Invalid Podman lease inventory");
  return row.Names;
}

function inventoryRows(output: Uint8Array): readonly unknown[] {
  let rows: unknown;
  try {
    rows = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(output));
  } catch {
    throw new Error("Invalid Podman lease inventory");
  }
  if (!Array.isArray(rows)) throw new Error("Invalid Podman lease inventory");
  return rows;
}

export async function listLiveLeaseIds(
  run: (request: CommandRequest) => Promise<CommandResult>,
  base: (argv: readonly string[], extras: Partial<CommandRequest>) => CommandRequest,
  uncreated: UncreatedLeases,
): Promise<ReadonlySet<string>> {
  // Marks are read before Podman is listed: a lease that materializes in between has its
  // container by then, and one whose mark was already cleared is fenced by the node's replacement
  // mark. A mark never covers a container that existed, so a removed one stays missing.
  const unused = await uncreated.list();
  // A created, paused or exited container can still own the lease's workspace. Only removal,
  // not a process exit, proves that the unit no longer holds the slot.
  const result = await run(
    base(["ps", "--all", "--format", "json"], { outputMaxBytes: 1_048_576 }),
  );
  if (
    result.code !== 0 ||
    result.timedOut ||
    result.outputLimitReached ||
    result.streamsClosedByBound
  )
    throw new Error("Podman lease inventory failed");
  const live = new Set<string>(unused);
  for (const row of inventoryRows(result.stdout)) {
    for (const name of inventoryNames(row)) {
      if (typeof name !== "string" || name === "")
        throw new Error("Invalid Podman lease inventory");
      const id = leaseIdFromUnitName(name) ?? leaseIdFromFetchUnitName(name);
      if (id !== undefined) live.add(id);
    }
  }
  return live;
}
