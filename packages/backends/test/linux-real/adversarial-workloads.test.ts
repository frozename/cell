import { afterAll, beforeAll, expect } from "bun:test";
import { tmpdir } from "node:os";

import type { AdversarialHarness } from "./adversarial/harness.js";
import type { AdversarialCaseName, AdversarialResult } from "./adversarial/types.js";

import { ADVERSARIAL_CASES } from "./adversarial/cases.js";
import { runDiskFill } from "./adversarial/disk-fill.js";
import { runForkBomb } from "./adversarial/fork-bomb.js";
import { createHarness } from "./adversarial/harness.js";
import { runMemoryExhaust } from "./adversarial/memory-exhaust.js";
import { runNetworkAttempt } from "./adversarial/network-attempt.js";
import { runProcProbe } from "./adversarial/proc-probe.js";
import { enforcedProjectQuota, realPodmanGate, realPodmanTest } from "./preflight.js";

type Runner = (harness: AdversarialHarness) => Promise<AdversarialResult>;

const ready = await realPodmanGate();
const plainTest = realPodmanTest(ready);
// The disk-fill case only means something where a project quota bounds the workspace filesystem;
// on other hosts that one case skips and the rest still run.
const quotaTest = realPodmanTest(ready && enforcedProjectQuota(tmpdir()));

const runners: Record<AdversarialCaseName, Runner> = {
  "fork-bomb": runForkBomb,
  "disk-fill": runDiskFill,
  "proc-probe": runProcProbe,
  "network-attempt": runNetworkAttempt,
  "memory-exhaust": runMemoryExhaust,
};

// Long fields are cut and, for the process probe, the output lines that name a host string are
// listed first, so a CI log shows which value leaked.
function describeFailure(result: AdversarialResult): string {
  const leaked =
    result.kind === "proc-probe"
      ? result.output
          .split("\n")
          .filter((line) => result.hostStrings.some((value) => line.includes(value)))
          .map((line) => line.slice(0, 200))
      : [];
  const text = JSON.stringify(result, (key, value: unknown) =>
    key === "output" && typeof value === "string" ? value.slice(0, 600) : value,
  );
  const probe =
    result.kind === "proc-probe"
      ? { visiblePids: result.visiblePids, readableForbidden: result.readableForbidden }
      : {};
  return JSON.stringify({ ...probe, leaked, result: text.slice(0, 3000) });
}

const harness = createHarness();

beforeAll(async () => {
  if (ready) await harness.prepare();
});

afterAll(async () => {
  if (ready) await harness.cleanup();
});

for (const adversarial of ADVERSARIAL_CASES) {
  const test = adversarial.requiresProjectQuota ? quotaTest : plainTest;
  // Kills: a backend change that lets a hostile workload past its limits (fork, disk, process
  // visibility, network or memory), or a case that stops running the workload it names.
  test(`adversarial workload ${adversarial.name} stays contained`, async () => {
    const result = await runners[adversarial.name](harness);
    expect(result.kind).toBe(adversarial.name);
    // On failure the received value is the (truncated) result object, so a CI log shows what escaped.
    expect(adversarial.contained(result) ? "contained" : describeFailure(result)).toBe("contained");
  }, 180_000);
}
