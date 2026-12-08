// The Bun version is pinned once, in package.json `packageManager`. The test
// preload and check:ci refuse to run under any other Bun: an older Bun has
// shipped timer defects that pass locally and fail elsewhere.
import { join } from "node:path";

const PIN = /^bun@(\d+\.\d+\.\d+)$/;

export function pinnedBunVersion(packageManager: unknown): string {
  const match = typeof packageManager === "string" ? PIN.exec(packageManager) : null;
  const version = match?.[1];
  if (version === undefined) {
    throw new Error('package.json packageManager must be an exact "bun@X.Y.Z" pin');
  }
  return version;
}

export function bunVersionProblem(pinned: string, actual: string): string | undefined {
  return pinned === actual
    ? undefined
    : `running under Bun ${actual}, but package.json pins bun@${pinned}`;
}

export async function assertPinnedBun(root: string, actual: string = Bun.version): Promise<void> {
  const manifest: unknown = await Bun.file(join(root, "package.json")).json();
  const packageManager =
    typeof manifest === "object" && manifest !== null && "packageManager" in manifest
      ? manifest.packageManager
      : undefined;
  const problem = bunVersionProblem(pinnedBunVersion(packageManager), actual);
  if (problem !== undefined) {
    throw new Error(problem);
  }
}
