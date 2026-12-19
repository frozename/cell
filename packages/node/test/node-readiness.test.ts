import type { BackendProbe, IsolationBackend } from "@cell/executor";

import { expect, test } from "bun:test";

import type { AdmissionCatalogue } from "../src/admission-catalogue.js";

import {
  createBackendProbeCache,
  createHealth,
  type OfferingProbe,
  waitForProbeOutcome,
} from "../src/node-service/health.js";
import { temporaryDatabase } from "./fixtures.js";
import {
  available,
  backendOffers,
  expireAll,
  type Flavour,
  manualDeadlines,
  notReady,
  type OfferedClass,
  probeRunning,
  probeSequenceBackend,
  type ScheduleDeadline,
  unavailable,
  wrapBackend,
} from "./node-readiness-fixture.js";

// Kills: treating an old catalogue's pending or cached success as proof that its replacement is available.
test.each([false, true])("readiness follows a replacement offer (overlap: %s)", async (overlap) => {
  using file = temporaryDatabase();
  const { backend, linux, darwin, catalogue } = backendOffers(file.path);
  const linuxProbe = Promise.withResolvers<BackendProbe>();
  const started = Promise.withResolvers<undefined>();
  const darwinProbe = Promise.withResolvers<BackendProbe>();
  const backends = new Map<Flavour, IsolationBackend>();
  let classes = [linux];
  let darwinProbes = 0;
  const resolve = (flavour: Flavour): IsolationBackend => {
    const existing = backends.get(flavour);
    if (existing !== undefined) return existing;
    const created = wrapBackend(backend, flavour, (): Promise<BackendProbe> => {
      if (flavour === "linux-container") {
        started.resolve(undefined);
        return linuxProbe.promise;
      }
      darwinProbes += 1;
      return darwinProbe.promise;
    });
    backends.set(flavour, created);
    return created;
  };
  const health = createHealth(
    (): AdmissionCatalogue => ({
      ...catalogue,
      classes,
      flavours: catalogue.flavours.filter(({ flavour }) =>
        classes.some((offered) => offered.flavours.includes(flavour)),
      ),
    }),
    resolve,
    new AbortController().signal,
    () => true,
  );
  const original = health();
  await started.promise;
  classes = [darwin];
  darwinProbe.resolve(unavailable);
  const replacement = overlap ? await Promise.race([health(), Bun.sleep(1)]) : notReady;
  linuxProbe.resolve(available);
  expect(replacement).toEqual(notReady);
  expect(await original).toEqual(notReady);
  expect(await health()).toEqual(notReady);
  expect(await health()).toEqual(notReady);
  expect(darwinProbes).toBe(1);
});

// Kills: starting another probe for each timed-out scrape, or discarding the probe verdict that settles later.
test("scrape deadlines neither duplicate nor abandon an in-flight backend probe", async () => {
  using file = temporaryDatabase();
  const { backend, linux, catalogue } = backendOffers(file.path);
  const probe = Promise.withResolvers<BackendProbe>();
  const { deadlines, schedule } = manualDeadlines(100);
  let probes = 0;
  let inFlight = 0;
  let mostInFlight = 0;
  const probed = wrapBackend(backend, "linux-container", (): Promise<BackendProbe> => {
    probes += 1;
    inFlight += 1;
    mostInFlight = Math.max(mostInFlight, inFlight);
    return probe.promise.finally((): void => {
      inFlight -= 1;
    });
  });
  const health = createHealth(
    (): AdmissionCatalogue => ({ ...catalogue, classes: [linux] }),
    () => probed,
    new AbortController().signal,
    () => true,
    {
      probeTimeoutMs: 100,
      scheduleProbeDeadline: schedule,
    },
  );
  const first = health();
  const second = health();
  expect(deadlines.size).toBe(2);
  expireAll(deadlines);
  expect(await first).toEqual(probeRunning);
  expect(await second).toEqual(probeRunning);
  expect({ probes, mostInFlight }).toEqual({ probes: 1, mostInFlight: 1 });
  probe.resolve(available);
  await probe.promise;
  await Bun.sleep(0);
  expect(await health()).toEqual({ live: true, ready: true });
  expect({ probes, mostInFlight }).toEqual({ probes: 1, mostInFlight: 1 });
});

// Kills: accepting a probe from a backend object after its offering has been replaced with another object.
test("a late verdict does not transfer to a replacement backend object", async () => {
  using file = temporaryDatabase();
  const { backend, linux, catalogue } = backendOffers(file.path);
  const originalProbe = Promise.withResolvers<BackendProbe>();
  const started = Promise.withResolvers<undefined>();
  let replacement = false;
  let originalProbes = 0;
  let replacementProbes = 0;
  const original = wrapBackend(backend, "linux-container", (): Promise<BackendProbe> => {
    originalProbes += 1;
    started.resolve(undefined);
    return originalProbe.promise;
  });
  const replaced = wrapBackend(backend, "linux-container", (): Promise<BackendProbe> => {
    replacementProbes += 1;
    return Promise.resolve(unavailable);
  });
  const health = createHealth(
    (): AdmissionCatalogue => ({ ...catalogue, classes: [linux] }),
    () => (replacement ? replaced : original),
    new AbortController().signal,
    () => true,
  );
  const pending = health();
  await started.promise;
  replacement = true;
  originalProbe.resolve(available);
  expect(await pending).toEqual(notReady);
  expect({ originalProbes, replacementProbes }).toEqual({
    originalProbes: 1,
    replacementProbes: 0,
  });
  expect(await health()).toEqual(notReady);
  expect(replacementProbes).toBe(1);
});

// Kills: probing the same resolved backend object once per class instead of coalescing its probe state.
test("classes sharing one backend object share its probe", async () => {
  using file = temporaryDatabase();
  const { backend, linux, catalogue } = backendOffers(file.path);
  const second = { ...linux, id: "second" };
  let probes = 0;
  const shared = wrapBackend(backend, "linux-container", (): Promise<BackendProbe> => {
    probes += 1;
    return Promise.resolve(available);
  });
  const health = createHealth(
    (): AdmissionCatalogue => ({ ...catalogue, classes: [linux, second] }),
    (): IsolationBackend => shared,
    new AbortController().signal,
    () => true,
  );
  expect(await health()).toEqual({ live: true, ready: true });
  expect(probes).toBe(1);
});

// Kills: retaining a verdict after an evaluation in which its offering was absent from the catalogue.
test("a verdict is invalidated when its offering leaves the catalogue", async () => {
  using file = temporaryDatabase();
  const { backend, linux, catalogue } = backendOffers(file.path);
  let classes: OfferedClass[] = [linux];
  let probes = 0;
  const shared = wrapBackend(backend, "linux-container", (): Promise<BackendProbe> => {
    probes += 1;
    return Promise.resolve(available);
  });
  const health = createHealth(
    (): AdmissionCatalogue => ({ ...catalogue, classes }),
    () => shared,
    new AbortController().signal,
    () => true,
  );
  expect(await health()).toEqual({ live: true, ready: true });
  classes = [];
  expect(await health()).toEqual(notReady);
  classes = [linux];
  expect(await health()).toEqual({ live: true, ready: true });
  expect(probes).toBe(2);
});

// Kills: letting one offering's cached verdict prove its replacement ready only because both resolve the same backend object.
test("a cached verdict does not transfer to a replacement offering", async () => {
  using file = temporaryDatabase();
  const { backend, linux, catalogue } = backendOffers(file.path);
  const replacement = { ...linux, id: "replacement" };
  let classes = [linux];
  let probes = 0;
  const shared = wrapBackend(backend, "linux-container", (): Promise<BackendProbe> => {
    probes += 1;
    return Promise.resolve(available);
  });
  const health = createHealth(
    (): AdmissionCatalogue => ({ ...catalogue, classes }),
    () => shared,
    new AbortController().signal,
    () => true,
  );
  expect(await health()).toEqual({ live: true, ready: true });
  classes = [replacement];
  expect(await health()).toEqual({ live: true, ready: true });
  expect(probes).toBe(2);
});

// Kills: re-probing a wedged backend on every scrape, or reporting its in-flight probe as a negative verdict.
test("a wedged backend neither delays another backend nor piles up probes", async () => {
  using file = temporaryDatabase();
  const { backend, linux, darwin, catalogue } = backendOffers(file.path);
  const hung = Promise.withResolvers<BackendProbe>();
  const { deadlines, schedule } = manualDeadlines(100);
  let linuxProbes = 0;
  let darwinProbes = 0;
  let darwinAvailable = true;
  const backends = new Map<Flavour, IsolationBackend>();
  const resolve = (flavour: Flavour): IsolationBackend => {
    const existing = backends.get(flavour);
    if (existing !== undefined) return existing;
    const created = wrapBackend(backend, flavour, (): Promise<BackendProbe> => {
      if (flavour === "linux-container") {
        linuxProbes += 1;
        return hung.promise;
      }
      darwinProbes += 1;
      return Promise.resolve(darwinAvailable ? available : unavailable);
    });
    backends.set(flavour, created);
    return created;
  };
  const health = createHealth(
    (): AdmissionCatalogue => ({ ...catalogue, classes: [linux, darwin] }),
    resolve,
    new AbortController().signal,
    () => true,
    {
      probeTtlMs: 0,
      probeTimeoutMs: 100,
      scheduleProbeDeadline: schedule,
    },
  );
  expect(await health()).toEqual({ live: true, ready: true });
  expect(deadlines.size).toBe(0);
  darwinAvailable = false;
  const scrapes = [health(), health(), health()];
  expect(deadlines.size).toBe(3);
  expireAll(deadlines);
  expect(await Promise.all(scrapes)).toEqual([probeRunning, probeRunning, probeRunning]);
  expect({ linuxProbes, darwinProbes }).toEqual({ linuxProbes: 1, darwinProbes: 2 });
});

// Kills: leaving scrape waiters subscribed after a deadline, or replacing a wedged probe outside its bounded generation age.
test("a wedged probe generation releases scrape waiters and is replaced at its age bound", async () => {
  using file = temporaryDatabase();
  const { backend } = backendOffers(file.path);
  const { probed, probes } = probeSequenceBackend(backend);
  const { deadlines, schedule } = manualDeadlines(100);
  let now = 0;
  const cache = createBackendProbeCache(() => true, {
    now: () => now,
    probeTimeoutMs: 100,
  });
  const offered = (): ReadonlyMap<string, IsolationBackend> => new Map([["offering", probed]]);
  function soleProbe(views: readonly OfferingProbe[]): OfferingProbe {
    const [probe] = views;
    if (probe === undefined) throw new Error("Expected one offering probe");
    return probe;
  }
  async function scrape(): Promise<void> {
    const view = soleProbe(cache(offered()));
    const outcome = waitForProbeOutcome([view], schedule, 100);
    expect(view.waiterCount()).toBe(1);
    expireAll(deadlines);
    expect(await outcome).toEqual({ kind: "deadline", inFlight: true });
    expect(view.waiterCount()).toBe(0);
  }
  async function immediateScrape(): Promise<void> {
    const view = soleProbe(cache(offered()));
    const outcome = waitForProbeOutcome([view], schedule, 100);
    expect(view.waiterCount()).toBe(0);
    expect(await outcome).toEqual({ kind: "deadline", inFlight: true });
    expect(view.waiterCount()).toBe(0);
  }
  await scrape();
  for (const _scrape of Array.from({ length: 20 })) {
    await immediateScrape();
  }
  expect(probes).toHaveLength(1);
  now = 499;
  await immediateScrape();
  expect(probes).toHaveLength(1);
  now = 500;
  await scrape();
  expect(probes).toHaveLength(2);
  now = 600;
  for (const _scrape of Array.from({ length: 20 })) {
    await immediateScrape();
  }
  expect(probes).toHaveLength(2);
});

// Kills: letting a wedged probe that was abandoned for age overwrite its replacement generation when it settles late.
test("a late abandoned probe verdict cannot overwrite its replacement", async () => {
  using file = temporaryDatabase();
  const { backend, linux, catalogue } = backendOffers(file.path);
  const probes: ReturnType<typeof Promise.withResolvers<BackendProbe>>[] = [];
  const { deadlines, schedule } = manualDeadlines(100);
  let now = 0;
  const probed = wrapBackend(backend, "linux-container", (): Promise<BackendProbe> => {
    const probe = Promise.withResolvers<BackendProbe>();
    probes.push(probe);
    return probe.promise;
  });
  const health = createHealth(
    (): AdmissionCatalogue => ({ ...catalogue, classes: [linux] }),
    () => probed,
    new AbortController().signal,
    () => true,
    {
      now: () => now,
      probeTimeoutMs: 100,
      scheduleProbeDeadline: schedule,
    },
  );
  const wedged = health();
  expireAll(deadlines);
  expect(await wedged).toEqual(probeRunning);
  now = 500;
  const replacement = health();
  expect(probes).toHaveLength(2);
  const replacementProbe = probes[1];
  if (replacementProbe === undefined) throw new Error("Expected the replacement probe");
  replacementProbe.resolve(unavailable);
  expect(await replacement).toEqual(notReady);
  const abandonedProbe = probes[0];
  if (abandonedProbe === undefined) throw new Error("Expected the abandoned probe");
  abandonedProbe.resolve(available);
  await Bun.sleep(0);
  expect(await health()).toEqual(notReady);
  expect(probes).toHaveLength(2);
});

// Kills: applying a late verdict to replacement offerings that the abandoned generation never tracked.
test("a late abandoned verdict does not validate a replacement offering", async () => {
  using file = temporaryDatabase();
  const { backend, linux, catalogue } = backendOffers(file.path);
  const replacementClass = { ...linux, id: "replacement" };
  const { probed, probes } = probeSequenceBackend(backend);
  const { deadlines, schedule } = manualDeadlines(100);
  let classes = [linux];
  let now = 0;
  const health = createHealth(
    (): AdmissionCatalogue => ({ ...catalogue, classes }),
    () => probed,
    new AbortController().signal,
    () => true,
    {
      now: () => now,
      probeTimeoutMs: 100,
      scheduleProbeDeadline: schedule,
    },
  );
  const wedged = health();
  expireAll(deadlines);
  expect(await wedged).toEqual(probeRunning);
  now = 500;
  classes = [replacementClass];
  const replacement = health();
  expect(probes).toHaveLength(2);
  const abandonedProbe = probes[0];
  const replacementProbe = probes[1];
  if (abandonedProbe === undefined || replacementProbe === undefined) {
    throw new Error("Expected both probe generations");
  }
  abandonedProbe.resolve(available);
  await Bun.sleep(0);
  expireAll(deadlines);
  expect(await replacement).toEqual(probeRunning);
  replacementProbe.resolve(unavailable);
  await Bun.sleep(0);
  expect(await health()).toEqual(notReady);
  expect(probes).toHaveLength(2);
});

// Kills: invalidating only the current generation when an offering disappears, so a stale abandoned verdict covers its re-addition.
test("an abandoned verdict does not cover an offering re-added after a gap", async () => {
  using file = temporaryDatabase();
  const { backend } = backendOffers(file.path);
  const { probed, probes } = probeSequenceBackend(backend);
  let now = 0;
  let present = true;
  const cache = createBackendProbeCache(() => present, {
    now: () => now,
    probeTimeoutMs: 100,
  });
  const none: ReadonlyMap<string, IsolationBackend> = new Map();
  const one: ReadonlyMap<string, IsolationBackend> = new Map([["offering", probed]]);
  cache(one);
  now = 500;
  cache(one);
  const replacement = probes[1];
  if (replacement === undefined) throw new Error("Expected the replacement probe");
  replacement.resolve(unavailable);
  await Bun.sleep(0);
  present = false;
  cache(none);
  present = true;
  cache(one);
  expect(probes).toHaveLength(3);
  const abandoned = probes[0];
  if (abandoned === undefined) throw new Error("Expected the abandoned probe");
  abandoned.resolve(available);
  await Bun.sleep(0);
  const [probe] = cache(one);
  if (probe === undefined) throw new Error("Expected the re-added offering probe");
  expect(probe.verdict()).toBeUndefined();
});

// Kills: probing the lease state again when rechecking the catalogue after a backend probe.
test("one readiness scrape probes lease state once", async () => {
  using file = temporaryDatabase();
  const { backend, linux, catalogue } = backendOffers(file.path);
  const probed = wrapBackend(backend, "linux-container", () => Promise.resolve(available));
  let stateProbes = 0;
  const health = createHealth(
    (): AdmissionCatalogue => ({ ...catalogue, classes: [linux] }),
    () => probed,
    new AbortController().signal,
    (): boolean => {
      stateProbes += 1;
      return true;
    },
  );
  expect(await health()).toEqual({ live: true, ready: true });
  expect(stateProbes).toBe(1);
});

// Kills: letting an older scrape publish readiness after a newer scrape observed unavailable lease state.
test("a newer lease-state failure supersedes an older scrape", async () => {
  using file = temporaryDatabase();
  const { backend, linux, catalogue } = backendOffers(file.path);
  const { probed, probes } = probeSequenceBackend(backend);
  let stateReady = true;
  const health = createHealth(
    (): AdmissionCatalogue => ({ ...catalogue, classes: [linux] }),
    () => probed,
    new AbortController().signal,
    () => stateReady,
  );
  const older = health();
  expect(probes).toHaveLength(1);
  stateReady = false;
  expect(await health()).toEqual({ live: true, ready: false, reason: "state-unavailable" });
  const probe = probes[0];
  if (probe === undefined) throw new Error("Expected the backend probe");
  probe.resolve(available);
  expect(await older).toEqual({ live: true, ready: false, reason: "state-unavailable" });
});

// Kills: retaining every churned offering in a wedged generation, or letting wedged probes prevent all later replacements.
test("catalogue churn neither grows a wedged generation nor pins it forever", async () => {
  using file = temporaryDatabase();
  const { backend } = backendOffers(file.path);
  const { probed, probes } = probeSequenceBackend(backend);
  let now = 0;
  let currentKey = "seed";
  const cache = createBackendProbeCache((key) => key === currentKey, {
    now: () => now,
    probeTimeoutMs: 100,
  });
  function scrape(key: string): void {
    currentKey = key;
    const [probe] = cache(new Map([[key, probed]]));
    if (probe === undefined) throw new Error("Expected one offering probe");
    expect(probe.verdict()).toBeUndefined();
  }
  scrape(currentKey);
  now = 500;
  scrape(currentKey);
  now = 1000;
  scrape(currentKey);
  expect(probes).toHaveLength(3);
  for (let index = 0; index < 140; index += 1) scrape(`churn-${String(index)}`);
  const wedged = probes[2];
  if (wedged === undefined) throw new Error("Expected the wedged probe");
  wedged.resolve(available);
  await Bun.sleep(0);
  scrape(currentKey);
  expect(probes).toHaveLength(4);
  now = 1500;
  scrape(currentKey);
  expect(probes).toHaveLength(4);
});

// Kills: forgetting an unresolved wedged probe instead of counting it toward the in-flight cap until it settles.
test("wedged probe replacement waits for a capped probe to settle", async () => {
  using file = temporaryDatabase();
  const { backend } = backendOffers(file.path);
  const { probed, probes } = probeSequenceBackend(backend);
  let now = 0;
  const cache = createBackendProbeCache(() => true, {
    now: () => now,
    probeTtlMs: 0,
    probeTimeoutMs: 100,
  });
  const one: ReadonlyMap<string, IsolationBackend> = new Map([["offering", probed]]);
  cache(one);
  now = 500;
  cache(one);
  now = 1000;
  cache(one);
  expect(probes).toHaveLength(3);
  now = 1500;
  cache(one);
  expect(probes).toHaveLength(3);
  const oldest = probes[0];
  if (oldest === undefined) throw new Error("Expected the oldest probe generation");
  oldest.resolve(available);
  await Bun.sleep(0);
  cache(one);
  expect(probes).toHaveLength(4);
});

// Kills: forgetting unresolved generations in the in-flight accounting, so every wedged generation age-out starts another probe.
test("repeated scrapes against a never-settling probe stay below the in-flight cap", async () => {
  using file = temporaryDatabase();
  const { backend, linux, catalogue } = backendOffers(file.path);
  const { probed, probes } = probeSequenceBackend(backend);
  const { deadlines, schedule } = manualDeadlines(100);
  let now = 0;
  const health = createHealth(
    (): AdmissionCatalogue => ({ ...catalogue, classes: [linux] }),
    () => probed,
    new AbortController().signal,
    () => true,
    {
      now: () => now,
      probeTimeoutMs: 100,
      scheduleProbeDeadline: schedule,
    },
  );
  for (const _scrape of Array.from({ length: 100 })) {
    const pending = health();
    expireAll(deadlines);
    expect(await pending).toEqual(probeRunning);
    now += 500;
  }
  expect(probes).toHaveLength(3);
});

// Kills: discarding a completed probe verdict only because its generation was abandoned while the replacement is pending.
test("an abandoned probe verdict is accepted while its replacement is pending", async () => {
  using file = temporaryDatabase();
  const { backend, linux, catalogue } = backendOffers(file.path);
  const { probed, probes } = probeSequenceBackend(backend);
  const { deadlines, schedule } = manualDeadlines(100);
  let now = 0;
  const health = createHealth(
    (): AdmissionCatalogue => ({ ...catalogue, classes: [linux] }),
    () => probed,
    new AbortController().signal,
    () => true,
    {
      now: () => now,
      probeTimeoutMs: 100,
      scheduleProbeDeadline: schedule,
    },
  );
  const wedged = health();
  expireAll(deadlines);
  expect(await wedged).toEqual(probeRunning);
  now = 500;
  const replacement = health();
  expect(probes).toHaveLength(2);
  const abandonedProbe = probes[0];
  const replacementProbe = probes[1];
  if (abandonedProbe === undefined || replacementProbe === undefined) {
    throw new Error("Expected both probe generations");
  }
  abandonedProbe.resolve(available);
  const early = await Promise.race([
    replacement.then((): "settled" => "settled"),
    Bun.sleep(1).then((): "blocked" => "blocked"),
  ]);
  expireAll(deadlines);
  expect(early).toBe("settled");
  expect(await replacement).toEqual({ live: true, ready: true });
  replacementProbe.resolve(unavailable);
  await Bun.sleep(0);
  expect(await health()).toEqual({ live: true, ready: true });
});

// Kills: leaving huge finite timeouts unclamped, so multiplying one for the generation bound overflows to infinity.
test("a finite probe timeout is clamped to ten minutes", async () => {
  using file = temporaryDatabase();
  const { backend, linux, catalogue } = backendOffers(file.path);
  const { probed, probes } = probeSequenceBackend(backend);
  const scheduled: number[] = [];
  const schedule: ScheduleDeadline = (expire, ms): (() => void) => {
    scheduled.push(ms);
    expire();
    return (): void => undefined;
  };
  let now = 0;
  const health = createHealth(
    (): AdmissionCatalogue => ({ ...catalogue, classes: [linux] }),
    () => probed,
    new AbortController().signal,
    () => true,
    { now: () => now, probeTimeoutMs: Number.MAX_VALUE, scheduleProbeDeadline: schedule },
  );
  expect(await health()).toEqual(probeRunning);
  now = 2_999_999;
  expect(await health()).toEqual(probeRunning);
  expect(probes).toHaveLength(1);
  now = 3_000_000;
  expect(await health()).toEqual(probeRunning);
  expect(probes).toHaveLength(2);
  expect(scheduled).toEqual([600_000, 600_000, 600_000]);
});

// Kills: a zero probe timeout scheduling zero-ms scrape deadlines and expiring every generation immediately.
test("probe timeouts are clamped to one millisecond", async () => {
  using file = temporaryDatabase();
  const { backend, linux, catalogue } = backendOffers(file.path);
  const { probed } = probeSequenceBackend(backend);
  const deadlines = new Set<() => void>();
  const scheduled: number[] = [];
  const schedule: ScheduleDeadline = (expire, ms): (() => void) => {
    scheduled.push(ms);
    deadlines.add(expire);
    return (): void => {
      deadlines.delete(expire);
    };
  };
  const health = createHealth(
    (): AdmissionCatalogue => ({ ...catalogue, classes: [linux] }),
    () => probed,
    new AbortController().signal,
    () => true,
    {
      probeTimeoutMs: 0,
      scheduleProbeDeadline: schedule,
    },
  );
  const pending = health();
  expireAll(deadlines);
  expect(await pending).toEqual(probeRunning);
  expect(scheduled).toEqual([1]);
});

// Kills: carrying NaN or infinity into the scrape deadline and disabling generation replacement.
test.each([Number.NaN, Number.POSITIVE_INFINITY])(
  "a non-finite probe timeout falls back to the default",
  async (probeTimeoutMs) => {
    using file = temporaryDatabase();
    const { backend, linux, catalogue } = backendOffers(file.path);
    const { probed, probes } = probeSequenceBackend(backend);
    const scheduled: number[] = [];
    const schedule: ScheduleDeadline = (expire, ms): (() => void) => {
      scheduled.push(ms);
      expire();
      return (): void => undefined;
    };
    let now = 0;
    const health = createHealth(
      (): AdmissionCatalogue => ({ ...catalogue, classes: [linux] }),
      () => probed,
      new AbortController().signal,
      () => true,
      { now: () => now, probeTimeoutMs, scheduleProbeDeadline: schedule },
    );
    expect(await health()).toEqual(probeRunning);
    now = 14_999;
    expect(await health()).toEqual(probeRunning);
    expect(probes).toHaveLength(1);
    now = 15_000;
    expect(await health()).toEqual(probeRunning);
    expect(probes).toHaveLength(2);
    expect(scheduled).toEqual([3_000, 3_000, 3_000]);
  },
);
