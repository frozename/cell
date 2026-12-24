import { expect, test } from "bun:test";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { EXEC_WRAPPER, SIGNALLABLE_EXEC_WRAPPER } from "../src/linux/exec-wrapper.js";
import { runPodmanProcess } from "../src/linux/process.js";

/**
 * Runs a wrapper with recording `setsid` and `env` stand-ins first on PATH. Each logs its argv a
 * line at a time and then runs the rest of its arguments, as the real tools do once they have
 * reset the session and the signal dispositions.
 */
async function launch(wrapper: string): Promise<{ log: string[]; stdout: string }> {
  const bin = await mkdtemp(join(tmpdir(), "cell-wrapper-signal-"));
  const log = join(bin, "log");
  try {
    await writeFile(
      join(bin, "setsid"),
      `#!/bin/sh\nprintf '%s\\n' setsid "$@" >> '${log}'\nexec "$@"\n`,
    );
    await writeFile(
      join(bin, "env"),
      `#!/bin/sh\nprintf '%s\\n' env "$@" >> '${log}'\n[ "$1" = --default-signal=INT,QUIT ] && [ "$2" = -- ] || exit 125\nshift 2\nexec "$@"\n`,
    );
    await chmod(join(bin, "setsid"), 0o755);
    await chmod(join(bin, "env"), 0o755);
    const result = await runPodmanProcess({
      argv: ["/bin/sh", "-c", wrapper, "cell-exec", "marker", "", "/bin/sh", "-c", "echo ran"],
      env: { PATH: `${bin}:/usr/bin:/bin` },
      timeoutMs: 20_000,
    });
    const recorded = await readFile(log, "utf8").catch(() => "");
    return {
      log: recorded.split("\n").filter((line) => line !== ""),
      stdout: new TextDecoder().decode(result.stdout),
    };
  } finally {
    await rm(bin, { recursive: true, force: true });
  }
}

// Kills: launching a signallable payload in the wrapper's own process group, or leaving SIGINT and
// SIGQUIT ignored as an asynchronous list inherits them without job control.
test("the signallable wrapper starts the payload in its own session with default signals", async () => {
  const { log, stdout } = await launch(SIGNALLABLE_EXEC_WRAPPER);
  expect(log).toEqual([
    "setsid",
    "env",
    "--default-signal=INT,QUIT",
    "--",
    "/bin/sh",
    "-c",
    "echo ran",
    "env",
    "--default-signal=INT,QUIT",
    "--",
    "/bin/sh",
    "-c",
    "echo ran",
  ]);
  expect(stdout).toBe("ran\n");
}, 30_000);

// Kills: changing how the default wrapper launches its payload when signals are off.
test("the default wrapper launches the payload directly", async () => {
  const { log, stdout } = await launch(EXEC_WRAPPER);
  expect(log).toEqual([]);
  expect(stdout).toBe("ran\n");
}, 30_000);
