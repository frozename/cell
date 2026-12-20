import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { SCRATCH_CHECK_NAME } from "#linux-backend";

const SETTLE_TIMEOUT_MS = 15_000;
const POLL_MS = 25;
const SAFE_PATH = /^[\w./-]+$/u;

export interface ScratchBarrier {
  /** The Podman path to hand the backend, so every scratch check it runs is logged. */
  readonly podmanPath: string;
  /** Writes the wrapper and truncates the log; call once before the backend runs Podman. */
  readonly install: () => Promise<void>;
  /**
   * Resolves once the unit has completed at least `starts` scratch checks successfully and every
   * attempt has returned, so no scratch-check process is left in the unit for a process listing to
   * race. A failed attempt never counts toward `starts`, so a retry must succeed to satisfy it. It
   * reads the wrapper's log only and never inspects a pid. It throws when the deadline passes.
   */
  readonly settle: (unit: string, starts: number, timeoutMs?: number) => Promise<void>;
}

function assertSafe(...paths: readonly string[]): void {
  for (const path of paths) {
    if (!SAFE_PATH.test(path)) throw new Error("scratch barrier path needs shell-safe characters");
  }
}

// The wrapper logs around the unit's scratch-check exec only and passes every other call, and the
// scratch check's own output and exit status, through unchanged. A zero status logs "end" and any
// other status logs "fail", so only successful completions can satisfy a settle.
function wrapperScript(realPodman: string, log: string): string {
  assertSafe(realPodman, log);
  return `#!/bin/sh
unit=
check=
prev=
for arg in "$@"; do
  if [ "$prev" = exec ] && [ -z "$unit" ]; then unit=$arg; fi
  if [ "$arg" = ${SCRATCH_CHECK_NAME} ]; then check=1; fi
  prev=$arg
done
if [ -z "$check" ]; then exec ${realPodman} "$@"; fi
echo "begin $unit" >> ${log}
${realPodman} "$@"
code=$?
if [ "$code" -eq 0 ]; then echo "end $unit" >> ${log}; else echo "fail $unit" >> ${log}; fi
exit $code
`;
}

function count(lines: readonly string[], event: string, unit: string): number {
  return lines.filter((line) => line === `${event} ${unit}`).length;
}

export function scratchBarrier(dir: string, name: string, realPodman: string): ScratchBarrier {
  const podmanPath = join(dir, `podman-${name}`);
  const log = join(dir, `${name}.log`);
  return {
    podmanPath,
    install: async (): Promise<void> => {
      await writeFile(log, "");
      await writeFile(podmanPath, wrapperScript(realPodman, log), { mode: 0o755 });
    },
    settle: async (unit, starts, timeoutMs = SETTLE_TIMEOUT_MS): Promise<void> => {
      const deadline = Date.now() + timeoutMs;
      for (;;) {
        const lines = (await readFile(log, "utf8")).split("\n");
        const begun = count(lines, "begin", unit);
        const succeeded = count(lines, "end", unit);
        const failed = count(lines, "fail", unit);
        if (succeeded >= starts && succeeded + failed === begun) return;
        if (Date.now() >= deadline) {
          throw new Error(
            `scratch checks of ${unit} did not settle: ${String(begun)} begun, ${String(succeeded)} succeeded, ${String(failed)} failed, ${String(starts)} expected`,
          );
        }
        await Bun.sleep(POLL_MS);
      }
    },
  };
}
