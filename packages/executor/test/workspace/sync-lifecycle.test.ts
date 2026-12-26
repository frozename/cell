import type { ManifestEntry, SyncPlanResponse } from "@cell/contract";

import {
  type ArchiveEntry,
  type ArchiveReader,
  type LeaseState,
  SyncLeaseInvalid,
  SyncReject,
  WorkspaceSync,
} from "@cell/executor";
import { expect, test } from "bun:test";
import { createHash } from "node:crypto";

const data = new TextEncoder().encode("a");
const file: ManifestEntry = {
  path: "a",
  type: "file",
  size: 1,
  mtime: 1000,
  mode: 0o644,
  sha256: createHash("sha256").update(data).digest("hex"),
};
const entry: ArchiveEntry = {
  path: "a",
  type: "file",
  size: 1,
  mtime: "1.0009",
  mode: 0o644,
  data,
  sparse: false,
};

function fixture(initial: ManifestEntry[] = []): {
  sync: WorkspaceSync;
  calls: { uploads: readonly ArchiveEntry[]; removes: readonly string[] }[];
  advance: (value: number) => void;
} {
  let now = 0;
  let id = 0;
  const calls: { uploads: readonly ArchiveEntry[]; removes: readonly string[] }[] = [];
  const sync = new WorkspaceSync(
    () => now,
    () => `plan${String(++id)}`,
    {
      removeEntries(removes): Promise<void> {
        calls.push({ uploads: [], removes });
        return Promise.resolve();
      },
      installEntries(uploads): Promise<void> {
        const call = calls[calls.length - 1];
        if (call !== undefined) call.uploads = uploads;
        return Promise.resolve();
      },
    },
    () => Promise.resolve({ commit: () => true }),
    initial,
    true,
  );
  return {
    sync,
    calls,
    advance: (value: number): void => {
      now = value;
    },
  };
}
function reader(entries: ArchiveEntry[], bytes = 10): ArchiveReader {
  return {
    read(): Promise<{ entries: ArchiveEntry[]; bytes: number }> {
      return Promise.resolve({ entries, bytes });
    },
  };
}

async function failure(operation: Promise<unknown>): Promise<unknown> {
  try {
    await operation;
    return undefined;
  } catch (error) {
    return error;
  }
}

const leaseQueries = new WeakMap<WorkspaceSync, Map<string, () => LeaseState>>();
function planSync(
  sync: WorkspaceSync,
  lease: string,
  query: () => LeaseState,
  desired: ManifestEntry[],
  inspected?: ManifestEntry[],
): Promise<SyncPlanResponse> {
  let queries = leaseQueries.get(sync);
  if (queries === undefined) {
    queries = new Map();
    leaseQueries.set(sync, queries);
  }
  queries.set(lease, query);
  return sync.plan(lease, query, desired, inspected);
}
function applySync(
  sync: WorkspaceSync,
  lease: string,
  planId: string,
  bytes: number,
  source: ArchiveReader,
  signal = new AbortController().signal,
): Promise<{ applied: number; bytes: number }> {
  const query =
    leaseQueries.get(sync)?.get(lease) ?? ((): LeaseState => ({ state: "active", expiresAt: 100 }));
  return sync.apply(lease, query, signal, planId, bytes, source);
}

// Kills: reporting a reader error instead of lease termination when both occur.
test("reports termination when the reader fails after release", async () => {
  let active = true;
  const { sync } = fixture();
  const plan = await planSync(
    sync,
    "lease",
    () => ({ state: active ? "active" : "released", expiresAt: 100 }),
    [file],
  );
  const source: ArchiveReader = {
    read: () => {
      active = false;
      return Promise.reject(new Error("read failed"));
    },
  };
  expect(await failure(applySync(sync, "lease", plan.planId, 10, source))).toBeInstanceOf(
    SyncLeaseInvalid,
  );
  expect(sync.isReady()).toBe(false);
});

// Kills: checking the manifest before lease state.
test("reports a released lease before invalid arguments", async () => {
  const { sync } = fixture();
  expect(
    await planSync(sync, "lease", () => ({ state: "released", expiresAt: 100 }), [
      file,
      file,
    ]).catch((error: unknown) => error),
  ).toBeInstanceOf(SyncLeaseInvalid);
});

// Kills: accepting fractional or unsafe lease expiration timestamps.
test("rejects invalid lease expiration integers", async () => {
  for (const expiresAt of [100.5, Number.MAX_VALUE, -1]) {
    const { sync } = fixture();
    expect(
      await planSync(sync, "lease", () => ({ state: "active", expiresAt }), [file]).catch(
        (error: unknown) => error,
      ),
    ).toBeInstanceOf(SyncReject);
  }
});

// Kills: validating ignored symlink archive modes.
test("accepts special symlink modes and rejects special file modes", async () => {
  const { sync } = fixture();
  const link: ManifestEntry = {
    path: "link",
    type: "symlink",
    link: "a",
    size: 0,
    mtime: 1000,
    mode: 0o777,
  };
  const plan = await planSync(sync, "lease", () => ({ state: "active", expiresAt: 100 }), [
    file,
    link,
  ]);
  const archiveLink = {
    ...entry,
    path: "link",
    type: "symlink",
    link: "a",
    size: 0,
    data: new Uint8Array(),
    mode: 0o4777,
  };
  expect(await applySync(sync, "lease", plan.planId, 10, reader([entry, archiveLink]))).toEqual({
    applied: 2,
    bytes: 10,
  });
  const next = await planSync(sync, "lease", () => ({ state: "active", expiresAt: 100 }), [
    { ...file, mtime: 2000 },
  ]);
  expect(
    await failure(
      applySync(sync, "lease", next.planId, 10, reader([{ ...entry, mtime: "2", mode: 0o4777 }])),
    ),
  ).toBeInstanceOf(SyncReject);
});

// Kills: checking busy before the live lease on concurrent operations.
test("lease state precedes conflicts", async () => {
  const { sync } = fixture();
  let active = true;
  const query = (): LeaseState => ({ state: active ? "active" : "released", expiresAt: 100 });
  const controller = new AbortController();
  const plan = await sync.plan("lease", query, [file]);
  const pending = sync.apply("lease", query, controller.signal, plan.planId, 10, {
    read: () => new Promise(() => undefined),
  });
  active = false;
  expect(
    await sync.plan("lease", query, [file, file]).catch((error: unknown) => error),
  ).toBeInstanceOf(SyncLeaseInvalid);
  expect(
    await failure(sync.apply("lease", query, controller.signal, "bad", -1, reader([]))),
  ).toBeInstanceOf(SyncLeaseInvalid);
  controller.abort();
  expect(await failure(pending)).toBeInstanceOf(SyncLeaseInvalid);
  expect(sync.isReady()).toBe(false);
});

// Kills: losing the preempted result when the termination signal fires during a read.
test("maps termination during a stalled read to preempted", async () => {
  const { sync } = fixture();
  let state: LeaseState["state"] = "active";
  const query = (): LeaseState => ({ state, expiresAt: 100 });
  const controller = new AbortController();
  const plan = await sync.plan("lease", query, [file]);
  const pending = sync.apply("lease", query, controller.signal, plan.planId, 10, {
    read: () => new Promise(() => undefined),
  });
  state = "preempted";
  controller.abort();
  expect(await failure(pending)).toHaveProperty("code", "preempted");
  expect(sync.isReady()).toBe(false);
});

// Kills: removing the immediate post-read lease check even when later validation fails.
test("checks lease immediately after reading before validating the archive", async () => {
  const { sync, calls } = fixture();
  let afterRead = false;
  const query = (): LeaseState => {
    if (afterRead) {
      afterRead = false;
      return { state: "released", expiresAt: 100 };
    }
    return { state: "active", expiresAt: 100 };
  };
  const plan = await sync.plan("lease", query, [file]);
  const source: ArchiveReader = {
    read: () => {
      afterRead = true;
      return Promise.resolve({
        bytes: 10,
        get entries() {
          afterRead = false;
          return [];
        },
      });
    },
  };
  expect(
    await failure(
      sync.apply("lease", query, new AbortController().signal, plan.planId, 10, source),
    ),
  ).toBeInstanceOf(SyncLeaseInvalid);
  expect(calls).toHaveLength(0);
});

// Kills: removing the post-commit lease check and returning success after termination.
test("checks lease after commit before reporting success", async () => {
  let afterCommit = false;
  const query = (): LeaseState => {
    if (afterCommit) {
      afterCommit = false;
      return { state: "released", expiresAt: 100 };
    }
    return { state: "active", expiresAt: 100 };
  };
  const sync = new WorkspaceSync(
    () => 0,
    () => "plan",
    {
      removeEntries: (): Promise<void> => Promise.resolve(),
      installEntries: (): Promise<void> => Promise.resolve(),
    },
    () =>
      Promise.resolve({
        commit: () => {
          afterCommit = true;
          return true;
        },
      }),
  );
  const plan = await sync.plan("lease", query, [file]);
  expect(
    await failure(
      sync.apply("lease", query, new AbortController().signal, plan.planId, 10, reader([entry])),
    ),
  ).toBeInstanceOf(SyncLeaseInvalid);
  expect(sync.isReady()).toBe(false);
});

// Kills: publishing when commit refuses a release racing the commit boundary.
test("publisher guards its commit against lease termination", async () => {
  for (const race of [false, true]) {
    let state: LeaseState["state"] = "active";
    let published = false;
    let receivedLease = "";
    const query = (): LeaseState => ({ state, expiresAt: 100 });
    const controller = new AbortController();
    const sync = new WorkspaceSync(
      () => 0,
      () => "plan",
      {
        removeEntries: (): Promise<void> => Promise.resolve(),
        installEntries: (): Promise<void> => Promise.resolve(),
      },
      (_manifest, lease, live, signal) =>
        Promise.resolve({
          commit: () => {
            receivedLease = lease;
            if (race) state = "released";
            if (live().state !== "active" || signal.aborted) return false;
            published = true;
            return true;
          },
        }),
    );
    const plan = await sync.plan("lease", query, [file]);
    const result = await failure(
      sync.apply("lease", query, controller.signal, plan.planId, 10, reader([entry])),
    );
    expect(receivedLease).toBe("lease");
    expect(published).toBe(!race);
    expect(sync.isReady()).toBe(!race);
    if (race) expect(result).toBeInstanceOf(SyncLeaseInvalid);
    else expect(result).toBeUndefined();
  }
});

// Kills: ignoring a publisher refusal when the lease still appears active.
test("does not mark ready after a refused commit", async () => {
  const query = (): LeaseState => ({ state: "active", expiresAt: 100 });
  const sync = new WorkspaceSync(
    () => 0,
    () => "plan",
    {
      removeEntries: (): Promise<void> => Promise.resolve(),
      installEntries: (): Promise<void> => Promise.resolve(),
    },
    () => Promise.resolve({ commit: () => false }),
  );
  const plan = await sync.plan("lease", query, [file]);
  expect(
    await failure(
      sync.apply("lease", query, new AbortController().signal, plan.planId, 10, reader([entry])),
    ),
  ).toBeInstanceOf(SyncReject);
  expect(sync.isReady()).toBe(false);
});

// Kills: rejecting valid symlink manifest modes.
test("ignores the symlink mode in the manifest", async () => {
  const { sync } = fixture();
  const link: ManifestEntry = {
    path: "link",
    type: "symlink",
    link: "a",
    size: 0,
    mtime: 1000,
    mode: 0o777,
  };
  expect(
    (await planSync(sync, "lease", () => ({ state: "active", expiresAt: 100 }), [link])).need,
  ).toEqual(["link"]);
});

// Kills: waiting indefinitely on an applier or publication stage after lease termination.
test("aborts stalled mutation and publication stages", async () => {
  for (const stage of ["apply", "publish"]) {
    let state: LeaseState["state"] = "active";
    const query = (): LeaseState => ({ state, expiresAt: 100 });
    const controller = new AbortController();
    let reached = (): void => undefined;
    const started = new Promise<void>((resolve) => {
      reached = resolve;
    });
    let published = false;
    const sync = new WorkspaceSync(
      () => 0,
      () => "plan",
      {
        removeEntries: (): Promise<void> => {
          if (stage === "apply") {
            reached();
            return new Promise(() => undefined);
          }
          return Promise.resolve();
        },
        installEntries: (): Promise<void> => Promise.resolve(),
      },
      () => {
        if (stage === "publish") {
          reached();
          return new Promise(() => undefined);
        }
        return Promise.resolve({
          commit: () => {
            published = true;
            return true;
          },
        });
      },
    );
    const plan = await sync.plan("lease", query, [file]);
    const pending = sync.apply("lease", query, controller.signal, plan.planId, 10, reader([entry]));
    await started;
    state = "released";
    controller.abort();
    expect(await failure(pending)).toBeInstanceOf(SyncLeaseInvalid);
    expect(sync.isReady()).toBe(false);
    expect(published).toBe(false);
  }
});

// Kills: reporting a conflict before malformed arguments.
test("validates arguments before a live conflict", async () => {
  const { sync } = fixture();
  const query = (): LeaseState => ({ state: "active", expiresAt: 100 });
  const controller = new AbortController();
  const plan = await sync.plan("lease", query, [file]);
  const pending = sync.apply("lease", query, controller.signal, plan.planId, 10, {
    read: () => new Promise(() => undefined),
  });
  expect(
    await sync.plan("lease", query, [file, file]).catch((error: unknown) => error),
  ).toBeInstanceOf(SyncReject);
  expect(
    await failure(sync.apply("lease", query, controller.signal, plan.planId, -1, reader([]))),
  ).toBeInstanceOf(SyncReject);
  expect(
    await failure(sync.apply("lease", query, controller.signal, plan.planId, 10, reader([], 11))),
  ).toBeInstanceOf(SyncReject);
  controller.abort();
  await failure(pending);
});

// Kills: leaving a workspace ready after a consumed plan rejects a missing entry.
test("keeps the workspace unready after a missing archive entry", async () => {
  const { sync } = fixture();
  const plan = await planSync(sync, "lease", () => ({ state: "active", expiresAt: 100 }), [file]);
  expect(await failure(applySync(sync, "lease", plan.planId, 10, reader([])))).toBeInstanceOf(
    SyncReject,
  );
  expect(sync.isReady()).toBe(false);
});

// Kills: allowing a raw schema exception for an empty generated plan identifier.
test("rejects an empty generated plan identifier", async () => {
  const sync = new WorkspaceSync(
    () => 0,
    () => "",
    {
      removeEntries: (): Promise<void> => Promise.resolve(),
      installEntries: (): Promise<void> => Promise.resolve(),
    },
    () => Promise.resolve({ commit: () => true }),
  );
  expect(
    await sync
      .plan("lease", () => ({ state: "active", expiresAt: 100 }), [file])
      .catch((error: unknown) => error),
  ).toBeInstanceOf(SyncReject);
});

// Kills: returning reject instead of quota for request or archive byte limits.
test("reports quota for request and received archive limits", async () => {
  for (const archiveBytes of [10, 536870913]) {
    const { sync } = fixture();
    const query = (): LeaseState => ({ state: "active", expiresAt: 100 });
    const plan = await sync.plan("lease", query, [file]);
    const requested = archiveBytes === 10 ? 536870913 : 10;
    expect(
      await failure(
        sync.apply(
          "lease",
          query,
          new AbortController().signal,
          plan.planId,
          requested,
          reader([entry], archiveBytes),
        ),
      ),
    ).toHaveProperty("code", "quota");
  }
});

// Kills: ignoring the node's remaining storage quota.
test("enforces remaining storage before mutation", async () => {
  const sync = new WorkspaceSync(
    () => 0,
    () => "plan",
    {
      removeEntries: (): Promise<void> => Promise.resolve(),
      installEntries: (): Promise<void> => Promise.resolve(),
    },
    () => Promise.resolve({ commit: () => true }),
    [],
    true,
    () => 0,
  );
  const query = (): LeaseState => ({ state: "active", expiresAt: 100 });
  const plan = await sync.plan("lease", query, [file]);
  expect(
    await failure(
      sync.apply("lease", query, new AbortController().signal, plan.planId, 10, reader([entry])),
    ),
  ).toHaveProperty("code", "quota");
});

// Kills: evaluating an archive accessor before validation.
test("rejects archive data accessors without invoking them", async () => {
  const { sync, calls } = fixture();
  const query = (): LeaseState => ({ state: "active", expiresAt: 100 });
  const plan = await sync.plan("lease", query, [file]);
  let count = 0;
  const upload = {
    ...entry,
    get data(): Uint8Array {
      count++;
      return data;
    },
  };
  expect(
    await failure(
      sync.apply("lease", query, new AbortController().signal, plan.planId, 10, reader([upload])),
    ),
  ).toBeInstanceOf(SyncReject);
  expect(calls).toEqual([]);
  expect(count).toBe(0);
});

// Kills: starting installation before removal resolves or omitting the old type-change path.
test("removes a type change before installing it", async () => {
  const events: string[] = [];
  let release = (): void => undefined;
  let started = (): void => undefined;
  const removalStarted = new Promise<void>((resolve) => {
    started = resolve;
  });
  const sync = new WorkspaceSync(
    () => 0,
    () => "plan",
    {
      removeEntries: (paths): Promise<void> => {
        events.push(`remove:${paths.join(",")}`);
        started();
        return new Promise<void>((resolve) => {
          release = resolve;
        });
      },
      installEntries: (entries): Promise<void> => {
        events.push(`install:${entries.map((item) => item.path).join(",")}`);
        return Promise.resolve();
      },
    },
    () => Promise.resolve({ commit: () => true }),
    [{ path: "a", type: "directory", size: 0, mtime: 1000, mode: 0o755 }],
    true,
  );
  const query = (): LeaseState => ({ state: "active", expiresAt: 100 });
  const plan = await sync.plan("lease", query, [file]);
  const pending = sync.apply(
    "lease",
    query,
    new AbortController().signal,
    plan.planId,
    10,
    reader([entry]),
  );
  await removalStarted;
  expect(events).toEqual(["remove:a"]);
  release();
  await pending;
  expect(events).toEqual(["remove:a", "install:a"]);
});

// Kills: removing the expanded-content cap on the archive entries.
test("enforces the expanded content cap", async () => {
  const { sync } = fixture();
  const query = (): LeaseState => ({ state: "active", expiresAt: 100 });
  const plan = await sync.plan("lease", query, [{ ...file, size: 536870913 }]);
  expect(
    await failure(
      sync.apply(
        "lease",
        query,
        new AbortController().signal,
        plan.planId,
        10,
        reader([{ ...entry, size: 536870913 }]),
      ),
    ),
  ).toHaveProperty("code", "quota");
});

// Kills: allowing accessor exceptions to escape the validation boundary.
test("maps throwing manifest and archive accessors to reject", async () => {
  const { sync } = fixture();
  const query = (): LeaseState => ({ state: "active", expiresAt: 100 });
  const bad = {
    ...file,
    get path(): string {
      throw new Error("accessor");
    },
  };
  expect(await sync.plan("lease", query, [bad]).catch((error: unknown) => error)).toBeInstanceOf(
    SyncReject,
  );
  const plan = await sync.plan("lease", query, [file]);
  const upload = {
    ...entry,
    get data(): Uint8Array {
      throw new Error("accessor");
    },
  };
  expect(
    await failure(
      sync.apply("lease", query, new AbortController().signal, plan.planId, 10, reader([upload])),
    ),
  ).toBeInstanceOf(SyncReject);
});
