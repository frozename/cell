import type { IsolationBackend, IsolationUnit } from "@cell/executor";

import { backendsForPlatform } from "@cell/backends";
import { expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { NodeServiceDependencies } from "../src/index.js";

import { LeaseStore } from "../src/lease-store.js";
import { RuntimeRegistry } from "../src/node-service/runtime-registry.js";
import { unitInventory } from "../src/node-service/unit-inventory.js";
import { grant, limits } from "./fixtures.js";
import { configure } from "./node-service-fixture.js";

const image = `cell-check@sha256:${"a".repeat(64)}`;
const LEASE = "lazy-lease";
const unitLimits = { memGiB: 1, cpuPct: 100, pids: 16, timeoutS: 5, outputMaxBytes: 1024 };

interface Host {
  readonly root: string;
  /** Replaces the container listing the fake Podman prints for `ps`. */
  listContainers(names: readonly string[]): Promise<void>;
  /** A new backend instance over the same state root: what a node restart builds. */
  boot(): IsolationBackend;
}

async function withHost(check: (host: Host) => Promise<void>): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "cell-lazy-restart-"));
  try {
    const podmanPath = join(root, "bin", "podman");
    await mkdir(join(root, "bin"), { recursive: true });
    await mkdir(join(root, "workspaces"), { recursive: true, mode: 0o700 });
    await writeFile(
      podmanPath,
      '#!/bin/sh\nif [ "$5" = ps ]; then cat "$(dirname "$0")/ps.json"; fi\nexit 0\n',
    );
    await chmod(podmanPath, 0o755);
    const host: Host = {
      root,
      listContainers: (names) =>
        writeFile(
          join(root, "bin", "ps.json"),
          JSON.stringify(names.map((name) => ({ Names: [name] }))),
        ),
      boot: () => {
        const [backend] = backendsForPlatform("linux", {
          root,
          podmanPath,
          imageAllowlist: [image],
          envAllowlist: [],
          lazyLeaseContainer: true,
        });
        if (backend === undefined) throw new Error("no linux backend");
        return backend;
      },
    };
    await host.listContainers([]);
    await check(host);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

function seed(store: LeaseStore): void {
  const acquired = store.acquire(
    {
      ...grant,
      id: LEASE,
      slot: LEASE,
      admission: { flavour: "linux-container", effectivePriority: 0, preemptible: false },
    },
    limits,
  );
  if (!acquired.granted) throw new Error("seed lease was not granted");
}

function dependencies(backend: IsolationBackend): NodeServiceDependencies {
  const { liveLeaseIds: _liveLeaseIds, ...defaults } = configure(":memory:").deps;
  return { ...defaults, resolveBackend: (): IsolationBackend => backend };
}

async function register(backend: IsolationBackend): Promise<IsolationUnit> {
  if (backend.createWorkspace === undefined || backend.createLease === undefined)
    throw new Error("backend cannot provision");
  const workspaceRoot = await backend.createWorkspace(LEASE);
  return await backend.createLease({
    leaseId: LEASE,
    kind: "check",
    limits: unitLimits,
    workspaceRoot,
  });
}

async function startupInventory(store: LeaseStore, backend: IsolationBackend): Promise<void> {
  const inventory = unitInventory(dependencies(backend), store, () => 10_000, 60, 10_000);
  await inventory.reconcile(true);
}

// Kills: treating the Podman listing as complete evidence for a lazy lease, so a node restart
// expires a registered lease that has not been used yet as unit_missing, inside its TTL.
test("an unused lazy lease is still active after a restart inventory", async () => {
  await withHost(async (host) => {
    await register(host.boot());
    const store = new LeaseStore(":memory:", () => 100);
    seed(store);
    await startupInventory(store, host.boot());
    expect(store.lookupLease(LEASE)?.state).toBe("active");
    store.close();
  });
});

// Kills: keeping an uncreated mark after the lease's container exists, so a container that was
// created and then removed is reported live forever instead of expiring as missing.
test("a lazy lease whose container was created and removed expires as missing", async () => {
  await withHost(async (host) => {
    const unit = await register(host.boot());
    // The fake Podman accepts the create but cannot prove the scratch mounts, so this first use
    // fails after the create ran; the listing then shows no container, as after a removal.
    const attempt = await unit
      .spawn({
        execId: "first-use",
        argv: ["/bin/true"],
        cwd: ".",
        env: {},
        stdin: new Blob().stream(),
        signal: new AbortController().signal,
        limits: unitLimits,
      })
      .then(() => "started")
      .catch((error: unknown) => (error instanceof Error ? error.message : "failed"));
    expect(attempt).toContain("scratch");
    const store = new LeaseStore(":memory:", () => 100);
    seed(store);
    await startupInventory(store, host.boot());
    expect(store.lookupLease(LEASE)?.state).toBe("expired");
    store.close();
  });
});

// Kills: reading the uncreated records once per backend instance, so a record dropped after
// startup, as when a lease the previous run never used ends, frees nothing until another restart.
test("deleting an unused lazy lease's record lets the next reconcile end it", async () => {
  await withHost(async (host) => {
    await register(host.boot());
    const store = new LeaseStore(":memory:", () => 100);
    seed(store);
    const inventory = unitInventory(dependencies(host.boot()), store, () => 10_000, 60, 10_000);
    await inventory.reconcile(true);
    expect(store.lookupLease(LEASE)?.state).toBe("active");
    await inventory.reconcile();
    expect(store.lookupLease(LEASE)?.state).toBe("active");
    await rm(join(host.root, "uncreated-leases", `cell-${LEASE}`));
    await inventory.reconcile();
    expect(store.lookupLease(LEASE)?.state).toBe("expired");
    store.close();
  });
});

// Kills: ending a lease the previous run acquired without telling its backend, so the record of a
// lease that was never used keeps the ended row cleanup-pending and its slot held for good.
test("an unused lazy lease of the previous run frees its slot once it ends", async () => {
  await withHost(async (host) => {
    await register(host.boot());
    const store = new LeaseStore(":memory:", () => 100);
    seed(store);
    const deps = dependencies(host.boot());
    const inventory = unitInventory(deps, store, () => 10_000, 60, 10_000);
    await inventory.reconcile(true);
    expect(store.lookupLease(LEASE)?.state).toBe("active");
    store.release(LEASE, grant.client);
    const registry = new RuntimeRegistry(
      deps,
      store,
      inventory.unconfirmed,
      () => undefined,
      "off",
    );
    expect(await registry.units.terminate(LEASE, "released")).toEqual({ cleaned: false });
    expect(store.lookupLease(LEASE)?.cleanupPending).toBe(true);
    await inventory.reconcile();
    expect(store.lookupLease(LEASE)).toMatchObject({ state: "released", cleanupPending: false });
    store.close();
  });
});

// Kills: dropping the record of a lease that is still active, so the next reconcile ends a lease
// the previous run acquired as unit_missing inside its TTL.
test("a terminate of a previous run's lease that is still active keeps its record", async () => {
  await withHost(async (host) => {
    await register(host.boot());
    const store = new LeaseStore(":memory:", () => 100);
    seed(store);
    const deps = dependencies(host.boot());
    const inventory = unitInventory(deps, store, () => 10_000, 60, 10_000);
    await inventory.reconcile(true);
    const registry = new RuntimeRegistry(
      deps,
      store,
      inventory.unconfirmed,
      () => undefined,
      "off",
    );
    expect(await registry.units.terminate(LEASE, "released")).toEqual({ cleaned: false });
    await inventory.reconcile();
    expect(store.lookupLease(LEASE)?.state).toBe("active");
    store.close();
  });
});
