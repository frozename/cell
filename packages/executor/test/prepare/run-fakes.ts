import type { DataPlaneError } from "@cell/contract";
import type {
  CacheTuple,
  DependencyCacheStore,
  DependencyInputs,
  DependencyPreparer,
  DependencyViews,
  EntryCheck,
  FillOutcome,
  RunPrepareContext,
  ValidatedInputs,
} from "@cell/executor";

import { InputSlots, TupleLocks } from "@cell/executor";

import { digest, inputs, lockfile, memberPaths, origin } from "./fixture.js";
import { computePatchSetDigest, deriveCacheKey } from "./paced.js";

export const stored = { manifestSha256: "a".repeat(64), bytes: 4096, inodes: 5 };
export const built = { ok: true, ...stored } satisfies FillOutcome;

function tupleKey(tuple: CacheTuple): string {
  return JSON.stringify([tuple.client, tuple.namespace, tuple.cacheKey]);
}

class MemoryCache implements DependencyCacheStore {
  readonly entries = new Map<string, { manifestSha256: string }>();
  readonly failures = new Map<string, number>();
  readonly views = new Map<string, CacheTuple & { members: readonly string[] }>();

  private readonly calls: string[];

  constructor(calls: string[]) {
    this.calls = calls;
  }

  quarantinedUntil(t: CacheTuple, _nowS: number): number | undefined {
    return this.failures.get(tupleKey(t));
  }
  quarantine(t: CacheTuple, untilS: number, _reason: string): void {
    this.calls.push("quarantine");
    this.failures.set(tupleKey(t), untilS);
  }
  entry(t: CacheTuple): { manifestSha256: string } | undefined {
    return this.entries.get(tupleKey(t));
  }
  recordEntry(t: CacheTuple, s: typeof stored, _nowS: number): void {
    this.calls.push("recordEntry");
    this.entries.set(tupleKey(t), s);
  }
  touch(_t: CacheTuple, _nowS: number): void {
    this.calls.push("touch");
  }
  removeEntry(t: CacheTuple): void {
    this.calls.push("removeEntry");
    this.entries.delete(tupleKey(t));
  }
  setView(leaseId: string, v: (CacheTuple & { members: readonly string[] }) | null): void {
    this.calls.push("setView");
    if (v === null) this.views.delete(leaseId);
    else this.views.set(leaseId, v);
  }
}

export class FakePreparer implements DependencyPreparer {
  readonly platform = {
    os: "linux",
    arch: "amd64",
    imageDigest: "sha256:" + "b".repeat(64),
  } as const;
  readonly registryIdentity = "registry";
  readonly registryOrigins = [origin];
  fetchPermitted = true;
  dependencyInputs: DependencyInputs = inputs;
  views: DependencyViews | null = null;
  check: EntryCheck = "valid";
  outcome: FillOutcome = built;
  onFill: (signal: AbortSignal) => Promise<FillOutcome> = () => Promise.resolve(this.outcome);
  onReadInputs: () => void = () => undefined;
  onCheckEntry: () => void = () => undefined;
  onDiscard: () => void = () => undefined;
  onSuspend: () => void = () => undefined;
  onExpose: () => void = () => undefined;
  readonly exposed: (DependencyViews | null)[] = [];
  readonly validated: ValidatedInputs[] = [];

  private readonly calls: string[];
  private suspended = false;

  constructor(calls: string[]) {
    this.calls = calls;
  }

  readInputs(_signal: AbortSignal): Promise<DependencyInputs> {
    this.calls.push("readInputs");
    this.onReadInputs();
    return Promise.resolve(this.dependencyInputs);
  }
  checkEntry(_t: CacheTuple, hash: string, depth: "fast" | "full"): Promise<EntryCheck> {
    this.calls.push(`checkEntry:${depth}:${hash}`);
    this.onCheckEntry();
    return Promise.resolve(this.check);
  }
  discard(_t: CacheTuple): Promise<void> {
    this.calls.push("discard");
    this.onDiscard();
    return Promise.resolve();
  }
  suspend(): Promise<void> {
    this.calls.push("suspend");
    this.onSuspend();
    this.suspended = true;
    return Promise.resolve();
  }
  fill(_t: CacheTuple, validated: ValidatedInputs, signal: AbortSignal): Promise<FillOutcome> {
    this.calls.push("fill");
    this.validated.push(validated);
    return this.onFill(signal);
  }
  expose(views: DependencyViews | null): Promise<void> {
    this.calls.push("expose");
    this.onExpose();
    this.exposed.push(views);
    this.views = views;
    this.suspended = false;
    return Promise.resolve();
  }
  currentViews(): DependencyViews | null {
    return this.suspended ? null : this.views;
  }
}

interface Scenario {
  readonly calls: string[];
  readonly retired: string[];
  readonly preparer: FakePreparer;
  readonly store: MemoryCache;
  readonly clock: { now: number };
  readonly lease: { error?: DataPlaneError };
  readonly controller: AbortController;
  readonly ctx: RunPrepareContext;
  readonly tuple: CacheTuple;
  readonly views: DependencyViews;
}

const fixture = new FakePreparer([]);
const fixtureKey = await deriveCacheKey({
  ...fixture.platform,
  lockfileBytes: lockfile.bytes,
  bun: "1.4.3",
  kind: "check",
  registryIdentity: fixture.registryIdentity,
  patchSetDigest: await computePatchSetDigest([]),
});

export function scenario(): Scenario {
  const calls: string[] = [];
  const retired: string[] = [];
  const preparer = new FakePreparer(calls);
  const store = new MemoryCache(calls);
  const clock = { now: 1000 };
  const lease: { error?: DataPlaneError } = {};
  const controller = new AbortController();
  const ctx: RunPrepareContext = {
    preparer,
    store,
    locks: new TupleLocks(),
    slots: new InputSlots(),
    leaseId: "lease-a",
    client: "client-a",
    namespace: "c".repeat(64),
    kind: "check",
    prepareNetwork: "registry",
    bun: "1.4.3",
    lockfileDigest: digest(lockfile.bytes),
    nowS: () => clock.now,
    leaseError: () => lease.error,
    signal: controller.signal,
    retire: (reason) => {
      retired.push(reason);
    },
  };
  const tuple = {
    client: ctx.client,
    namespace: ctx.namespace,
    cacheKey: fixtureKey,
  };
  const views = {
    namespace: tuple.namespace,
    cacheKey: tuple.cacheKey,
    manifestSha256: stored.manifestSha256,
    members: memberPaths,
  };
  return { calls, retired, preparer, store, clock, lease, controller, ctx, tuple, views };
}
