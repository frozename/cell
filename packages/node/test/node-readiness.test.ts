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
import { configure } from "./node-service-fixture.js";

type OfferedClass = AdmissionCatalogue["classes"][number];
type Flavour = IsolationBackend["flavour"];
type ScheduleDeadline = (expire: () => void, ms: number) => () => void;

function backendOffers(path: string): {
  backend: IsolationBackend;
  linux: OfferedClass;
  darwin: OfferedClass;
  catalogue: AdmissionCatalogue;
} {
  const { deps } = configure(path);
  const catalogue = deps.admission.catalogue();
  const source = catalogue.classes.find(({ kind }) => kind === "check" || kind === "build");
  if (source === undefined) throw new Error("Expected a fixture class");
  const backend = deps.resolveBackend(source.flavours[0], source.id);
  if (backend === undefined) throw new Error("Expected a fixture backend");
  return {
    backend,
    linux: { ...source, id: "linux", flavours: ["linux-container"] },
    darwin: { ...source, id: "darwin", flavours: ["darwin-native"] },
    catalogue: {
      ...catalogue,
      flavours: [
        { flavour: "linux-container", bun: [] },
        { flavour: "darwin-native", bun: [] },
      ],
    },
  };
}

function wrapBackend(
  backend: IsolationBackend,
  flavour: Flavour,
  probe: () => Promise<BackendProbe>,
): IsolationBackend {
  return { ...backend, flavour, probe };
}

function probeSequenceBackend(backend: IsolationBackend): {
  probed: IsolationBackend;
  probes: ReturnType<typeof Promise.withResolvers<BackendProbe>>[];
} {
  const probes: ReturnType<typeof Promise.withResolvers<BackendProbe>>[] = [];
  const probed = wrapBackend(backend, "linux-container", (): Promise<BackendProbe> => {
    const probe = Promise.withResolvers<BackendProbe>();
    probes.push(probe);
    return probe.promise;
  });
  return { probed, probes };
}

function manualDeadlines(expectedMs: number): {
  deadlines: Set<() => void>;
  schedule: ScheduleDeadline;
} {
  const deadlines = new Set<() => void>();
  return {
    deadlines,
    schedule(expire, ms): () => void {
      expect(ms).toBe(expectedMs);
      deadlines.add(expire);
      return (): void => {
        deadlines.delete(expire);
      };
    },
  };
}

function expireAll(deadlines: ReadonlySet<() => void>): void {
  for (const expire of [...deadlines]) expire();
}

const available = { available: true, detail: "available" } as const;
const unavailable = { available: false, detail: "unavailable" } as const;
const notReady = { live: true, ready: false, reason: "backend-unavailable" } as const;
const probeRunning = { live: true, ready: false, reason: "backend-probe-running" } as const;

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
  expect(probes).toHaveLength(5);
});

// Kills: letting retained wedged generations prevent replacement or accepting a verdict from one already forgotten.
test("wedged probe replacement continues and forgets the oldest generation", async () => {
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
  async function scrape(): Promise<void> {
    const pending = health();
    expireAll(deadlines);
    expect(await pending).toEqual(probeRunning);
  }
  await scrape();
  now = 500;
  await scrape();
  now = 1000;
  await scrape();
  expect(probes).toHaveLength(3);
  now = 1500;
  const replacement = health();
  expect(probes).toHaveLength(4);
  const forgotten = probes[0];
  const retained = probes[1];
  if (forgotten === undefined || retained === undefined) {
    throw new Error("Expected the first two probe generations");
  }
  forgotten.resolve(available);
  await Bun.sleep(0);
  expireAll(deadlines);
  expect(await replacement).toEqual(probeRunning);
  retained.resolve(available);
  await Bun.sleep(0);
  expect(await health()).toEqual({ live: true, ready: true });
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
