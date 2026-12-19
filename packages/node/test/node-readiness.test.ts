import type { BackendProbe, IsolationBackend } from "@cell/executor";

import { expect, test } from "bun:test";

import type { AdmissionCatalogue } from "../src/admission-catalogue.js";

import { createHealth } from "../src/node-service/health.js";
import { temporaryDatabase } from "./fixtures.js";
import { configure } from "./node-service-fixture.js";

type OfferedClass = AdmissionCatalogue["classes"][number];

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

const available = { available: true, detail: "available" } as const;
const unavailable = { available: false, detail: "unavailable" } as const;
const notReady = { live: true, ready: false, reason: "backend-unavailable" } as const;

// Kills: treating an old catalogue's pending or cached success as proof that its replacement is available.
test.each([false, true])("readiness follows a replacement offer (overlap: %s)", async (overlap) => {
  using file = temporaryDatabase();
  const { backend, linux, darwin, catalogue } = backendOffers(file.path);
  const linuxProbe = Promise.withResolvers<BackendProbe>();
  const started = Promise.withResolvers<undefined>();
  const darwinProbe = Promise.withResolvers<BackendProbe>();
  let classes = [linux];
  let darwinProbes = 0;
  const health = createHealth(
    (): AdmissionCatalogue => ({
      ...catalogue,
      classes,
      flavours: catalogue.flavours.filter(({ flavour }) =>
        classes.some((offered) => offered.flavours.includes(flavour)),
      ),
    }),
    (flavour): IsolationBackend => ({
      ...backend,
      flavour,
      probe(): Promise<BackendProbe> {
        if (flavour === "linux-container") {
          started.resolve(undefined);
          return linuxProbe.promise;
        }
        darwinProbes += 1;
        return darwinProbe.promise;
      },
    }),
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

// Kills: waiting for every probe before reporting ready, never expiring a wedged probe, or reusing it after timeout.
test("a wedged backend neither delays another backend's success nor poisons later scrapes", async () => {
  using file = temporaryDatabase();
  const { backend, linux, darwin, catalogue } = backendOffers(file.path);
  const hung = Promise.withResolvers<BackendProbe>();
  const deadlines = new Set<() => void>();
  let now = 0;
  let linuxProbes = 0;
  const health = createHealth(
    (): AdmissionCatalogue => ({ ...catalogue, classes: [linux, darwin] }),
    (flavour): IsolationBackend => ({
      ...backend,
      flavour,
      probe(): Promise<BackendProbe> {
        if (flavour === "darwin-native") {
          return Promise.resolve(now === 0 ? available : unavailable);
        }
        linuxProbes += 1;
        return linuxProbes === 1 ? hung.promise : Promise.resolve(available);
      },
    }),
    new AbortController().signal,
    () => true,
    {
      now: () => now,
      probeTtlMs: 10,
      probeTimeoutMs: 100,
      scheduleProbeDeadline(expire, ms): () => void {
        expect(ms).toBe(100);
        deadlines.add(expire);
        return (): void => {
          deadlines.delete(expire);
        };
      },
    },
  );
  expect(await Promise.race([health(), Bun.sleep(1)])).toEqual({ live: true, ready: true });
  expect(deadlines.size).toBe(1);
  now = 10;
  const pending = health();
  expect(await Promise.race([pending, Bun.sleep(1)])).toBeUndefined();
  expect(linuxProbes).toBe(1);
  const expirations = [...deadlines];
  for (const expire of expirations) expire();
  expect(await Promise.race([pending, Bun.sleep(1)])).toEqual(notReady);
  expect(deadlines.size).toBe(0);
  expect(await Promise.race([health(), Bun.sleep(1)])).toEqual({ live: true, ready: true });
  expect(linuxProbes).toBe(2);
});
