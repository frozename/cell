import type { CacheTuple } from "@cell/executor";

import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";

import type {
  DependencyCollectionClaim,
  DependencyCollectionOptions,
  DependencyCollectionResult,
  DependencyWatermarks,
  NodeService,
} from "../src/index.js";

import { createNodeService } from "../src/index.js";
import { LeaseStore } from "../src/lease-store.js";
import { clock, temporaryDatabase } from "./fixtures.js";
import { configure } from "./node-service-fixture.js";

const owner = "synthetic-cache";
const manifestSha256 = "f".repeat(64);
const namespace = "a".repeat(64);
// Key order is the reverse of use order, so an address-ordered collector picks the wrong entries.
const newest = { client: "example", namespace, cacheKey: "1".repeat(64) };
const middle = { client: "example", namespace, cacheKey: "2".repeat(64) };
const oldest = { client: "example", namespace, cacheKey: "3".repeat(64) };
const size = { manifestSha256, bytes: 100, inodes: 10 };

function collect(
  service: NodeService,
  options?: DependencyCollectionOptions,
): Promise<DependencyCollectionResult> {
  if (service.collectDependencies === undefined) throw new Error("Expected opt-in collection");
  return service.collectDependencies(0, options);
}

async function seeded(path: string): Promise<{
  service: NodeService;
  removals: CacheTuple[];
  now: number;
}> {
  const f = configure(path);
  const removals: CacheTuple[] = [];
  const service = await createNodeService({
    ...f.deps,
    dependencyRetention: {
      id: owner,
      remove: (claim: DependencyCollectionClaim): Promise<"removed"> => {
        removals.push({
          client: claim.client,
          namespace: claim.namespace,
          cacheKey: claim.cacheKey,
        });
        return Promise.resolve("removed");
      },
    },
  });
  const now = f.base.state.now;
  const seed = new LeaseStore(path, clock);
  try {
    seed.dependencyCache.recordEntry(oldest, size, now - 30, { owner, generation: "g3" });
    seed.dependencyCache.recordEntry(middle, size, now - 20, { owner, generation: "g2" });
    seed.dependencyCache.recordEntry(newest, size, now - 10, { owner, generation: "g1" });
  } finally {
    seed.close();
  }
  return { service, removals, now };
}

function claimIds(path: string): unknown[] {
  using db = new Database(path);
  return db.query("SELECT claimId FROM dependency_retained_entries").all();
}

// Kills: running collection whenever it is called, or treating usage equal to the high mark as above it.
test("usage at or below the high watermark collects nothing", async () => {
  using db = temporaryDatabase();
  const { service, removals } = await seeded(db.path);
  try {
    const result = await collect(service, {
      watermarks: { high: { bytes: 300, inodes: 30 }, low: { bytes: 0, inodes: 0 } },
    });
    expect(result).toEqual({ status: "below-watermark", removed: 0, deferred: 0 });
    expect(removals).toEqual([]);
  } finally {
    await service.close();
  }
});

// Kills: collecting by address instead of least recent use, or stopping above the low watermark.
test("bytes above the high watermark collect least recently used entries down to the low mark", async () => {
  using db = temporaryDatabase();
  const { service, removals } = await seeded(db.path);
  try {
    const result = await collect(service, {
      watermarks: { high: { bytes: 250, inodes: 1000 }, low: { bytes: 150, inodes: 1000 } },
    });
    expect(result).toEqual({ status: "complete", removed: 2, deferred: 0 });
    expect(removals).toEqual([oldest, middle]);
  } finally {
    await service.close();
  }
});

// Kills: ignoring the inode watermark when bytes are within bounds.
test("inodes above the high watermark start collection on their own", async () => {
  using db = temporaryDatabase();
  const { service, removals } = await seeded(db.path);
  try {
    const result = await collect(service, {
      watermarks: { high: { bytes: 10_000, inodes: 29 }, low: { bytes: 10_000, inodes: 20 } },
    });
    expect(result).toEqual({ status: "complete", removed: 1, deferred: 0 });
    expect(removals).toEqual([oldest]);
  } finally {
    await service.close();
  }
});

// Kills: a dry run that claims, removes or calls the owner, or reports candidates in another order.
test("a dry run reports the candidates it would collect and changes nothing", async () => {
  using db = temporaryDatabase();
  const { service, removals, now } = await seeded(db.path);
  try {
    const result = await collect(service, {
      dryRun: true,
      watermarks: { high: { bytes: 250, inodes: 1000 }, low: { bytes: 150, inodes: 1000 } },
    });
    expect(result).toEqual({
      status: "complete",
      removed: 0,
      deferred: 0,
      candidates: [
        { ...oldest, bytes: 100, inodes: 10, lastUsedAtS: now - 30 },
        { ...middle, bytes: 100, inodes: 10, lastUsedAtS: now - 20 },
      ],
    });
    const unbounded = await collect(service, { dryRun: true });
    expect(unbounded.candidates?.map(({ cacheKey }) => cacheKey)).toEqual(
      [oldest, middle, newest].map(({ cacheKey }) => cacheKey),
    );
    expect(removals).toEqual([]);
    expect(claimIds(db.path)).toEqual([{ claimId: null }, { claimId: null }, { claimId: null }]);
    expect(await collect(service)).toEqual({ status: "complete", removed: 3, deferred: 0 });
  } finally {
    await service.close();
  }
});

// Kills: accepting a low watermark above the high one or a negative or fractional bound.
test.each([
  ["low above high", { high: { bytes: 1, inodes: 1 }, low: { bytes: 2, inodes: 1 } }],
  ["negative", { high: { bytes: -1, inodes: 1 }, low: { bytes: -1, inodes: 0 } }],
  ["fractional", { high: { bytes: 1.5, inodes: 1 }, low: { bytes: 0, inodes: 0 } }],
] as const)("watermarks that are %s are refused", async (_name, watermarks) => {
  using db = temporaryDatabase();
  const { service, removals } = await seeded(db.path);
  try {
    const error = await collect(service, { watermarks }).catch((caught: unknown) => caught);
    expect(error).toMatchObject({ message: "Invalid dependency collection watermarks" });
    expect(removals).toEqual([]);
  } finally {
    await service.close();
  }
});

// Kills: a raw TypeError instead of the validation error when an embedder omits a watermark.
test.each([
  ["empty", {}],
  ["missing low", { high: { bytes: 1, inodes: 1 } }],
  ["null usage", { high: null, low: { bytes: 0, inodes: 0 } }],
] as const)("watermarks that are %s are refused", async (_name, shape) => {
  using db = temporaryDatabase();
  const { service, removals } = await seeded(db.path);
  try {
    const watermarks = shape as unknown as DependencyWatermarks;
    const error = await collect(service, { watermarks }).catch((caught: unknown) => caught);
    expect(error).toMatchObject({ message: "Invalid dependency collection watermarks" });
    expect(removals).toEqual([]);
  } finally {
    await service.close();
  }
});
