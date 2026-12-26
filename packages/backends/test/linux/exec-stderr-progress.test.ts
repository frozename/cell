import type { SpawnInArgs } from "@cell/backends";

import { expect, test } from "bun:test";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";

import { cleanup, harness, image, limits } from "./harness.js";
import { invocationGate } from "./invocation-fixture.js";

const LARGE = 1_048_576;

/** Runs the payload itself and ends stderr with the frame the exec wrapper appends. */
function payloadHook(root: string): string {
  return `case "$*" in *stderr-payload*)
${invocationGate(root)}
while [ "$1" != cell-exec ]; do shift; done
marker=$2
shift 3
"$@"
code=$?
printf '\\n%s:metrics:0:2048\\n' "$marker" >&2
exit "$code" ;;
esac
`;
}

// The streamed exec writes two lines: a consumer that asks for bytes while the first is being read
// earns the stream one further read by itself.
// Kills: an exec whose stderr is not read again after a line too short to deliver at once.
test.each([
  ["collected", ["note"]],
  ["streamed", ["note", "more"]],
] as const)(
  "a %s exec delivers short lines and then 1 MiB of stderr",
  async (kind, lines) => {
    const expected = `${lines.join("\n")}\n${"e".repeat(LARGE)}`;
    const short = lines.map((line) => `echo ${line}; /bin/sleep 0.2`).join("; ");
    const state = await harness();
    try {
      await writeFile(join(state.root, "podman-hook"), payloadHook(state.root));
      const leaseId = `stderr-${kind}`;
      await state.backend.createUnit({ leaseId, kind: "terminal", limits, image });
      await state.backend.startUnit(leaseId);
      const request: SpawnInArgs = {
        leaseId,
        execId: `${leaseId}-exec`,
        argv: [
          "/bin/sh",
          "-c",
          `(${short}; /usr/bin/head -c ${String(LARGE)} /dev/zero | /usr/bin/tr '\\000' e) >&2`,
          "stderr-payload",
        ],
        cwd: ".",
        env: {},
        stdin: null,
        limits: { ...limits, timeoutS: 5, outputMaxBytes: 2 * LARGE },
        signal: new AbortController().signal,
      };
      if (kind === "collected") {
        const { code, timedOut, stderr } = await state.backend.execUnit(request);
        expect({ code, timedOut }).toEqual({ code: 0, timedOut: false });
        expect(new TextDecoder().decode(stderr) === expected).toBe(true);
        return;
      }
      const stream = await state.backend.spawnInStream(request);
      const [stdout, stderr, result] = await Promise.all([
        new Response(stream.stdout).text(),
        new Response(stream.stderr).text(),
        stream.exited,
      ]);
      expect(result).toMatchObject({ rc: 0, timedOut: false, outputLimitReached: false });
      expect(stdout).toBe("");
      expect(stderr === expected).toBe(true);
    } finally {
      await cleanup(state.root);
    }
  },
  20_000,
);
