import type { AcquireRequest, ManifestEntry } from "@cell/contract";
import type { GitImportOutcome, IsolationBackend, IsolationUnit } from "@cell/executor";

import { SyncPlanResponseSchema } from "@cell/contract";
import { expect, spyOn, test } from "bun:test";

import type { ClientContentStore } from "../src/content-store.js";

import { reserveSupplied, reserveSyncBody } from "../src/data-plane/body-budget.js";
import { createNodeService, type NodeService, type NodeServiceDependencies } from "../src/index.js";
import { blob, contentFixture, settles } from "./content-fixture.js";
import { acquireInput, data } from "./control-fixtures.js";
import { temporaryDatabase } from "./fixtures.js";
import { configure, exchange, lease, refused, type ServiceConfig } from "./node-service-fixture.js";

const wire = 1024;
const stored = blob("s".repeat(4096));
// Four paths of one digest: the workspace gets 16 KiB, the node holds 4.
const manifest: ManifestEntry[] = ["a", "b", "c", "d"].map((path) => {
  const { sha256, size } = stored;
  return { path, type: "file", size, mtime: 0, mode: 0o644, sha256 };
});
const need = wire + stored.size;

type Service = ServiceConfig & {
  service: NodeService;
  /** Installs wait for this while it is set. */
  gate?: Promise<unknown> | undefined;
  installing: number;
  ended: number;
};

/** The fake backend, its installs held by the test's gate whatever their signal does. */
function gated(f: Service, backend: IsolationBackend): IsolationBackend {
  return {
    ...backend,
    async createLease(options): Promise<IsolationUnit> {
      const unit = await backend.createLease?.(options);
      if (unit?.workspaceApplier === undefined) throw new Error("no applier");
      const applier = unit.workspaceApplier;
      return {
        ...unit,
        workspaceApplier: {
          ...applier,
          async installEntries(entries): Promise<void> {
            f.installing += 1;
            await f.gate;
            f.ended += 1;
            await applier.installEntries(entries);
          },
        },
      };
    },
  };
}

async function withService(
  contentStore: ClientContentStore,
  budgets: Partial<NodeServiceDependencies>,
  body: (f: Service) => Promise<void>,
  prepare: (config: ServiceConfig) => void = () => undefined,
): Promise<void> {
  using db = temporaryDatabase();
  const config = configure(db.path);
  prepare(config);
  const resolve = config.deps.resolveBackend.bind(config.deps);
  const f = { ...config, installing: 0, ended: 0 } as Service;
  let slots = 0;
  const admission = {
    ...config.deps.admission,
    activeLeaseLimit: 8,
    poolTotals: { memGiB: 10, cpuQuotaPct: 100, slots: 8 },
    selectSlot: (): string => `slot-${String(++slots)}`,
  };
  f.service = await createNodeService({
    ...config.deps,
    ...budgets,
    admission,
    contentStore,
    resolveBackend: (flavour, id) => {
      const backend = resolve(flavour, id);
      return backend === undefined ? undefined : gated(f, backend);
    },
  });
  try {
    await body(f);
  } finally {
    await f.service.close();
  }
}

type Grant = Awaited<ReturnType<typeof lease>>;
interface Planned {
  readonly grant: Grant;
  apply(): ReturnType<typeof exchange>;
}

/** A lease of the client with a plan whose every file the store supplies. */
async function planned(f: Service, client = "client"): Promise<Planned> {
  const grant = await lease(f.service, f, { ...acquireInput, client });
  const reply = await exchange(f.service, grant, "sync-plan", { manifest }, undefined, client);
  const { planId, need: missing } = SyncPlanResponseSchema.parse(
    JSON.parse(reply.stdout.toString()),
  );
  expect(missing).toEqual([]);
  const args = { planId, bytes: wire };
  return {
    grant,
    apply: () => exchange(f.service, grant, "sync-apply", args, new Uint8Array(wire), client),
  };
}

// Kills: counting only a request's body, so applies of several leases together hold more supplied
// bytes than the budget; making the refused one wait; or holding the budget after an apply.
test("applies are refused once their supplied bytes fill a budget and fit again afterwards", async () => {
  await using content = await contentFixture();
  for (const client of ["client", "other"])
    await content.store.upload(client, "check", stored, stored.data);
  const budgets = { bodyBudgetBytes: 3 * need, bodyBudgetPerClientBytes: 2 * need };
  await withService(content.store, budgets, async (f) => {
    const gate = Promise.withResolvers<undefined>();
    f.gate = gate.promise;
    const [first, second, third] = [await planned(f), await planned(f), await planned(f)];
    const running = [first.apply(), second.apply()];
    expect(await settles(() => f.installing === 2)).toBe(true);
    const reply = await third.apply();
    refused(reply, "unavailable");
    expect(reply.stderr).toContain("Sync body capacity unavailable");
    expect(f.installing).toBe(2);
    // The client's share is full, the node's budget is not.
    running.push((await planned(f, "other")).apply());
    expect(await settles(() => f.installing === 3)).toBe(true);
    gate.resolve(undefined);
    for (const done of await Promise.all(running)) expect(done).toMatchObject({ sshExit: 0 });
    // The refused plan is still the lease's latest and now finds room.
    expect(await third.apply()).toMatchObject({ sshExit: 0, stderr: "" });
  });
});

// Kills: reading a digest once for each of its paths, or reserving the bytes of every path, so an
// apply that fits its budget is refused.
test("an apply fits a budget of its body and one copy of each supplied digest", async () => {
  await using content = await contentFixture();
  await content.store.upload("client", "check", stored, stored.data);
  await withService(content.store, { bodyBudgetBytes: need }, async (f) => {
    expect(await (await planned(f)).apply()).toMatchObject({ sshExit: 0, stderr: "" });
    expect(f.controls.installed.map(({ path }) => path)).toEqual(["a", "b", "c", "d"]);
    expect(new Set(f.controls.installed.map((entry) => entry.data)).size).toBe(1);
  });
  await withService(content.store, { bodyBudgetBytes: need - 1 }, async (f) => {
    refused(await (await planned(f)).apply(), "unavailable");
    expect(f.installing).toBe(0);
  });
});

// Kills: giving the budget back with the reply of a lease that ended, while its install still
// reads the supplied bytes; or never giving it back.
test("a lease that ends during its install holds the budget until the install has ended", async () => {
  await using content = await contentFixture();
  await content.store.upload("client", "check", stored, stored.data);
  await withService(content.store, { bodyBudgetBytes: need }, async (f) => {
    const gate = Promise.withResolvers<undefined>();
    const first = await planned(f);
    const second = await planned(f);
    f.gate = gate.promise;
    const applying = first.apply();
    expect(await settles(() => f.installing === 1)).toBe(true);
    data(await f.service.control.release(f.base.auth({ leaseId: first.grant.leaseId })));
    expect((await applying).sshExit).not.toBe(0);
    refused(await second.apply(), "unavailable");
    expect(f.ended).toBe(0);
    gate.resolve(undefined);
    expect(await settles(() => f.ended === 1)).toBe(true);
    expect(await second.apply()).toMatchObject({ sshExit: 0, stderr: "" });
  });
});

/** Runs `body` with a function that imports the same tree, `stored` at "a", into a new lease. */
async function withImports(
  content: ClientContentStore,
  bodyBudgetBytes: number,
  body: (f: Service, importing: () => ReturnType<typeof exchange>) => Promise<void>,
): Promise<void> {
  const head = "c".repeat(40);
  const input: AcquireRequest = { ...acquireInput, kind: "terminal", preemptible: false };
  await withService(
    content,
    { gitIn: "on", bodyBudgetBytes },
    async (f) => {
      await body(f, async () => {
        const grant = await lease(f.service, f, input);
        return await exchange(
          f.service,
          grant,
          "git-in",
          { head, bytes: wire },
          new Uint8Array(wire),
        );
      });
    },
    ({ controls }) => {
      controls.classKind = "terminal";
      controls.verbs = ["hello", "version", "probe", "exec", "run", "git-in"];
      controls.gitImport = (): Promise<GitImportOutcome> =>
        Promise.resolve({
          ok: true,
          head,
          entries: [{ path: "a", type: "file", mode: 0o644, data: stored.data }],
        });
    },
  );
}

// Kills: refusing an import because the files the store has of its tree find no room, although the
// import brought them itself; or reading them from the store without room for them.
test("the same tree imports again in a budget that only its bundle fits", async () => {
  await using content = await contentFixture();
  const reads = spyOn(content.store, "read");
  try {
    await withImports(content.store, need - 1, async (f, importing) => {
      for (const count of [1, 2, 3]) {
        expect(await importing()).toMatchObject({ sshExit: 0, stderr: "" });
        expect(f.ended).toBe(count);
        expect(f.controls.installed).toHaveLength(count);
        expect(f.controls.installed.at(-1)).toMatchObject({ path: "a", data: stored.data });
        expect(content.store.findMissing("client", "terminal", [stored])).toEqual([]);
      }
    });
    expect(reads).not.toHaveBeenCalled();
  } finally {
    reads.mockRestore();
  }
});

// Kills: never taking an import's files from the store, so that none is offered for a clone.
test("an import takes the files the store has from it while they fit the budget", async () => {
  await using content = await contentFixture();
  const reads = spyOn(content.store, "read");
  try {
    await withImports(content.store, need, async (_f, importing) => {
      expect(await importing()).toMatchObject({ sshExit: 0, stderr: "" });
      expect(reads).not.toHaveBeenCalled();
      expect(await importing()).toMatchObject({ sshExit: 0, stderr: "" });
      expect(reads).toHaveBeenCalledTimes(1);
    });
  } finally {
    reads.mockRestore();
  }
});

// Kills: reserving a body without its supplied bytes, so two requests can each hold one part and
// find no room for the other; or a refused request keeping a part.
test("a body and its supplied bytes are reserved together or not at all", () => {
  const first = reserveSyncBody("lease-1", "client", 40, 100, 100, 30);
  expect(first).toBeDefined();
  expect(reserveSyncBody("lease-2", "client", 10, 100, 100, 30)).toBeUndefined();
  const other = reserveSyncBody("lease-2", "client", 10, 100, 100, 20);
  expect(other).toBeDefined();
  // Both hold all they need, so both applies can go on.
  const taken = [
    reserveSupplied("lease-1", "client", 30, 100, 100),
    reserveSupplied("lease-2", "client", 20, 100, 100),
  ];
  expect(taken).not.toContain(undefined);
  first?.();
  other?.();
  // The bodies are gone; what the applies took over stays until they give it back, once each.
  expect(reserveSupplied("lease-3", "client", 51, 100, 100)).toBeUndefined();
  for (const release of taken) {
    release?.();
    release?.();
  }
  const whole = reserveSupplied("lease-3", "client", 100, 100, 100);
  expect(whole).toBeDefined();
  whole?.();
});
