import { afterAll, beforeAll, expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createHarness } from "../linux-real/adversarial/harness.js";

const limits = { memGiB: 1, cpuPct: 100, pids: 64, timeoutS: 5, outputMaxBytes: 1024 };

let scratch = "";

beforeAll(async () => {
  scratch = await mkdtemp(join(tmpdir(), "adversarial-harness-"));
});

afterAll(async () => {
  await rm(scratch, { recursive: true, force: true });
});

/** The arguments of the unit's create command, which the fake Podman records and then refuses. */
async function createArguments(name: string, evidenceSlice?: string): Promise<string[]> {
  const stateRoot = join(scratch, name);
  const workspaceRoot = join(stateRoot, "workspaces");
  await mkdir(workspaceRoot, { recursive: true });
  const podmanPath = join(stateRoot, "podman-fake");
  const log = join(stateRoot, "create.log");
  await writeFile(
    podmanPath,
    `#!/bin/sh
case " $* " in
  *" volume "*) exit 0 ;;
  *" create "*) printf '%s\\n' "$@" > '${log}'; exit 125 ;;
esac
`,
  );
  await chmod(podmanPath, 0o755);
  const harness = createHarness({
    stateRoot,
    workspaceRoot,
    podmanPath,
    ...(evidenceSlice === undefined ? {} : { evidenceSlice }),
  });
  let refusal: unknown;
  try {
    await harness.start("adv-slice", "terminal", limits);
  } catch (error) {
    refusal = error;
  }
  expect(refusal).toEqual(new Error("unit start failed (adv-slice)"));
  return (await readFile(log, "utf8")).trimEnd().split("\n");
}

// Kills: a harness that starts the evidence slice but does not hand it to the backend, so the unit
// runs elsewhere and the slice's counters stay at zero.
test("the harness creates its units in the evidence slice", async () => {
  const argv = await createArguments("with-slice", "cell_memory_test.slice");
  expect(argv[argv.indexOf("--cgroup-parent") + 1]).toBe("cell_memory_test.slice");
});

// Kills: stopping the slice only after a start that was seen to succeed, which leaves one behind when
// the start took effect and its command failed or gave no answer in time.
test("a slice is stopped even when its start failed", async () => {
  const stateRoot = join(scratch, "refused-start");
  const systemctl = join(scratch, "systemctl-refuses-start");
  const log = join(scratch, "systemctl.log");
  await writeFile(systemctl, `#!/bin/sh\necho "$*" >> '${log}'\n[ "$2" != start ]\n`);
  await chmod(systemctl, 0o755);
  const evidenceSlice = "cell_memory_test.slice";
  const harness = createHarness({ stateRoot, evidenceSlice, systemctl });
  await harness.cleanup();
  let refusal: unknown;
  try {
    await harness.prepare();
  } catch (error) {
    refusal = error;
  }
  expect(refusal).toEqual(new Error("evidence slice start failed"));
  await harness.cleanup();
  expect(await readFile(log, "utf8")).toBe(
    `--user start ${evidenceSlice}\n--user stop ${evidenceSlice}\n`,
  );
});

// Kills: placing the units of the other cases below a slice nobody asked for.
test("a harness without an evidence slice names no cgroup parent", async () => {
  expect(await createArguments("without-slice")).not.toContain("--cgroup-parent");
});
