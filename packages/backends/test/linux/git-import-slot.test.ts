import type {
  BackendProbe,
  IsolationUnit,
  LeaseState,
  WorkspaceApplier,
  WorkspacePublisher,
} from "@cell/executor";

import { LeaseRuntime } from "@cell/executor";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { GitImportGate } from "#linux-git-import-gate";

import { buildRoundTrip, type RoundTrip } from "./git-corpus.js";
import { fakePodman, FixtureRepo } from "./git-fixture.js";
import { cleanup, harness, image, limits, rejectionReason } from "./harness.js";

const refused = { ok: false, error: { code: "unavailable" } } as const;

let state: Awaited<ReturnType<typeof harness>>;
let trip: RoundTrip;

beforeEach(async () => {
  state = await harness({ dependencyOptions: { gitImport: true, gitImportConcurrency: 1 } });
  const git = await fakePodman(state.root);
  await writeFile(
    join(state.root, "podman-hook"),
    `if [ "$5" = run ]; then exec '${git.path}' "$@"; fi\n`,
  );
  trip = await buildRoundTrip(await FixtureRepo.create(state.root, "sha1"));
}, 30_000);

afterEach(async () => {
  await cleanup(state.root);
});

interface Lease {
  readonly runtime: LeaseRuntime;
  readonly gitIn: () => ReturnType<LeaseRuntime["gitIn"]>;
  readonly end: () => Promise<void>;
}

/** A lease of the backend under test, whose workspace is installed by `install`. */
async function lease(
  leaseId: string,
  install: WorkspaceApplier["installEntries"] = () => Promise.resolve(),
): Promise<Lease> {
  const workspaceRoot = join(state.root, "workspaces", leaseId);
  await mkdir(workspaceRoot, { recursive: true });
  const leased: LeaseState = { state: "active", expiresAt: 10_000 };
  let plans = 0;
  const runtime = new LeaseRuntime({
    backend: {
      flavour: "linux-container",
      probe: (): Promise<BackendProbe> => Promise.resolve({ available: true, detail: "ready" }),
      createLease: async (options): Promise<IsolationUnit> => ({
        ...(await state.backend.createLease(options)),
        workspaceApplier: {
          inspect: () => Promise.resolve([]),
          removeEntries: () => Promise.resolve(),
          installEntries: install,
        },
      }),
    },
    leaseId,
    kind: "terminal",
    limits,
    workspaceRoot,
    workspace: { origin: "fresh" },
    now: (): number => 0,
    leaseState: (): LeaseState => leased,
    nextId: (): string => `plan-${String(++plans)}`,
    publish: (): ReturnType<WorkspacePublisher> => Promise.resolve({ commit: () => true }),
    allowedEnv: new Set<string>(),
    isCredentialValue: (): boolean => false,
  });
  expect(await runtime.start()).toMatchObject({ ok: true });
  return {
    runtime,
    gitIn: () => runtime.gitIn({ head: trip.head, body: trip.body }),
    end: async (): Promise<void> => {
      leased.state = "released";
      await runtime.terminate("released");
    },
  };
}

/** An install that waits until it is let go, and tells when it has been reached. */
function held(): {
  readonly install: WorkspaceApplier["installEntries"];
  readonly reached: Promise<undefined>;
  readonly letGo: () => void;
} {
  const reached = Promise.withResolvers<undefined>();
  const hold = Promise.withResolvers<undefined>();
  return {
    install: async (): Promise<void> => {
      reached.resolve(undefined);
      await hold.promise;
    },
    reached: reached.promise,
    letGo: (): void => {
      hold.resolve(undefined);
    },
  };
}

/** Checks that exactly one import fits: a slot kept refuses the first, one freed twice allows both. */
async function expectOneSlot(): Promise<void> {
  const first = held();
  const publishing = (await lease("after-first", first.install)).gitIn();
  await Promise.race([first.reached, publishing]);
  expect(await (await lease("after-second")).gitIn()).toMatchObject(refused);
  first.letGo();
  expect(await publishing).toMatchObject({ ok: true });
}

// Kills: freeing an import's slot when the importer returns, while the node still holds the tree
// it publishes; or a lease unit that does not pass on how long the tree is in use.
test("an import keeps its slot until its tree is published", async () => {
  const first = held();
  const publishing = (await lease("publishing", first.install)).gitIn();
  await first.reached;
  const second = await lease("waiting");
  expect(await second.gitIn()).toMatchObject(refused);
  first.letGo();
  expect(await publishing).toMatchObject({ ok: true });
  expect(await second.gitIn()).toMatchObject({ ok: true });
  await expectOneSlot();
}, 30_000);

// Kills: a slot lost, or freed twice, when the publication fails.
test("a failed publication frees its import's slot once", async () => {
  const failing = await lease("failing", () => Promise.reject(new Error("no space")));
  expect(await failing.gitIn()).toMatchObject({ ok: false });
  await expectOneSlot();
}, 30_000);

// Kills: a slot freed at the lease's end while an install still reads the tree, lost when that
// install ends later, or freed twice; or a lease's end that waits for the install.
test("a lease that ends while its import is published frees the slot once the install ends", async () => {
  const late = held();
  const ending = await lease("ending", late.install);
  const publishing = ending.gitIn();
  await late.reached;
  await ending.end();
  expect(await publishing).toMatchObject({ ok: false, error: { code: "lease_invalid" } });
  expect(await (await lease("too-early")).gitIn()).toMatchObject(refused);
  late.letGo();
  await Bun.sleep(5);
  await expectOneSlot();
}, 30_000);

// Kills: holding the slot of an import that returned no tree until its caller says it is done, or
// that of a caller that names no such moment.
test("only an import that returned a tree keeps its slot past its return", async () => {
  const gate = new GitImportGate(1);
  const git = await fakePodman(state.root);
  const importer = gate.importer({ podman: [git.path], podmanEnv: {}, image });
  const never = new Promise<void>(() => undefined);
  const garbage = new TextEncoder().encode("not a bundle\n");
  expect(await importer.import(trip.head, garbage, undefined, never)).toEqual({
    ok: false,
    reason: "bundle-header",
  });
  expect(await importer.import(trip.head, trip.body)).toMatchObject({ ok: true });
  const failed = Promise.withResolvers<undefined>();
  expect(await importer.import(trip.head, trip.body, undefined, failed.promise)).toMatchObject({
    ok: true,
  });
  const unavailable = { ok: false, reason: "unavailable" } as const;
  expect(await importer.import(trip.head, trip.body)).toEqual(unavailable);
  failed.reject(new Error("the caller failed"));
  expect(await rejectionReason(failed.promise)).toContain("the caller failed");
  expect(await importer.import(trip.head, trip.body, undefined, never)).toMatchObject({ ok: true });
  expect(await importer.import(trip.head, trip.body)).toEqual(unavailable);
}, 30_000);
