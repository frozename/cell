import { expect, test } from "bun:test";

import type { AdmissionCatalogue } from "../src/admission-catalogue.js";

import { createHealth } from "../src/node-service/health.js";
import { temporaryDatabase } from "./fixtures.js";
import {
  available,
  backendOffers,
  expireAll,
  manualDeadlines,
  probeRunning,
  probeSequenceBackend,
} from "./node-readiness-fixture.js";

const GENERATION_AGE_MS = 500;
const TTL_MS = 60_000;

function capped(
  path: string,
  probeTtlMs: "default" | number,
): {
  readonly health: ReturnType<typeof createHealth>;
  readonly probes: ReturnType<typeof probeSequenceBackend>["probes"];
  readonly deadlines: ReadonlySet<() => void>;
  readonly advance: (ms: number) => void;
} {
  const { backend, linux, catalogue } = backendOffers(path);
  const { probed, probes } = probeSequenceBackend(backend);
  const { deadlines, schedule } = manualDeadlines(100);
  let now = 0;
  const health = createHealth(
    (): AdmissionCatalogue => ({ ...catalogue, classes: [linux] }),
    () => probed,
    new AbortController().signal,
    () => true,
    {
      ...(probeTtlMs === "default" ? {} : { probeTtlMs }),
      now: () => now,
      probeTimeoutMs: 100,
      scheduleProbeDeadline: schedule,
    },
  );
  return {
    health,
    probes,
    deadlines,
    advance: (ms): void => {
      now += ms;
    },
  };
}

async function fillCap(cell: ReturnType<typeof capped>): Promise<void> {
  for (const _generation of Array.from({ length: 3 })) {
    const scrape = cell.health();
    expireAll(cell.deadlines);
    expect(await scrape).toEqual(probeRunning);
    cell.advance(GENERATION_AGE_MS);
  }
  expect(cell.probes).toHaveLength(3);
}

// Kills: reporting a backend at its in-flight probe cap as backend-unavailable, or letting probe TTL age or free the capacity that never-settling probes hold.
test.each(["default", 0, -1])(
  "three never-settling probes keep reporting a running probe whatever the probe TTL (%s)",
  async (probeTtlMs) => {
    using file = temporaryDatabase();
    const cell = capped(file.path, probeTtlMs);
    await fillCap(cell);
    for (const elapsed of [GENERATION_AGE_MS, TTL_MS, 10 * TTL_MS]) {
      cell.advance(elapsed);
      const scrape = cell.health();
      expireAll(cell.deadlines);
      expect(await scrape).toEqual(probeRunning);
      expect(cell.probes).toHaveLength(3);
    }
  },
);

// Kills: starting a fourth probe or reporting not-ready after a capped probe settles with a verdict the pending generation can adopt.
test("a settling probe at the cap frees the backend and its verdict is served", async () => {
  using file = temporaryDatabase();
  const cell = capped(file.path, "default");
  await fillCap(cell);
  const oldest = cell.probes[0];
  if (oldest === undefined) throw new Error("Expected the oldest probe");
  oldest.resolve(available);
  await Bun.sleep(0);
  expect(await cell.health()).toEqual({ live: true, ready: true });
  expect(cell.probes).toHaveLength(3);
});
