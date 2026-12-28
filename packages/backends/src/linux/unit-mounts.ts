import type { DependencyCommands } from "./dependency-helper-process.js";

import { record } from "./dependency-inputs.js";
import { unitNames } from "./fetch-unit.js";
import { text } from "./validation.js";

function bindSources(mounts: unknown): string[] {
  // Podman prints null for a container without mounts.
  if (mounts === null) return [];
  if (!Array.isArray(mounts)) throw new Error("Invalid Podman mount listing");
  return mounts.map((mount: unknown) => {
    const source = record(mount) ? mount["Source"] : undefined;
    if (typeof source !== "string") throw new Error("Invalid Podman mount listing");
    return source;
  });
}

/**
 * The host paths mounted in any listed container, in any state. Rejects when a container cannot be
 * inspected, for example because it was removed after the listing.
 */
export async function mountedSources(commands: DependencyCommands): Promise<readonly string[]> {
  const names = [...(await unitNames(commands))].filter((name) => name !== "");
  if (names.length === 0) return [];
  const listed = await commands.run(
    commands.base(["inspect", "--type", "container", "--format", "{{json .Mounts}}", ...names], {
      outputMaxBytes: 16 * 1024 * 1024,
    }),
  );
  const rows = text(listed.stdout)
    .split(/\r?\n/u)
    .filter((row) => row !== "");
  if (
    listed.code !== 0 ||
    listed.timedOut ||
    listed.outputLimitReached ||
    rows.length !== names.length
  )
    throw new Error("Podman mount listing failed");
  return rows.flatMap((row) => bindSources(JSON.parse(row)));
}
