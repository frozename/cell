import type { StreamResult } from "@cell/contract";

import {
  type CachedCheck,
  type CheckCacheOptions,
  CheckResultCache,
  type DependencyPreparer,
  type DependencyViews,
  deriveActionKey,
  deriveInputTreeDigest,
  type ExecOptions,
  type InspectedEntry,
  type InspectionSlot,
  type IsolationUnit,
  type RevalidationRow,
  runCachedCheck,
  type ShadowOutcome,
  type StructuredExecResult,
  WorkPacer,
  type WorkspaceApplier,
} from "@cell/executor";
import { expect, test } from "bun:test";

import { FakeBackend, FakeClock } from "./fakes.js";

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const toolchain = {
  bun: "1.4.3",
  imageDigest: "sha256:" + "a".repeat(64),
  os: "linux",
  arch: "x64",
};
const synced = {
  path: "a.test.ts",
  type: "file",
  size: 4,
  mtimeNs: 0n,
  mode: 0o644,
  sha256: "b".repeat(64),
} as const satisfies InspectedEntry;
const workspace: readonly InspectedEntry[] = [synced];
const tree = (await deriveInputTreeDigest(workspace, new WorkPacer(() => undefined))) ?? "";

interface Child {
  readonly stdout?: string;
  readonly stderr?: string;
  readonly rc?: number;
}

type Platform = DependencyPreparer["platform"];

interface Request {
  readonly kind?: ExecOptions["kind"];
  /** A dependency preparer to mount on the unit; null mounts none. Defaults to a detached one. */
  readonly mount?: { readonly dependencies: DependencyPreparer } | null;
  /** The workspace the unit inspects completely; null gives the unit no complete inspector. */
  readonly workspace?: WorkspaceApplier["inspectComplete"] | readonly RevalidationRow[] | null;
  readonly env?: Readonly<Record<string, string>>;
  readonly outputMaxBytes?: number;
  readonly signal?: AbortSignal;
}

interface Run {
  readonly result: StructuredExecResult;
  readonly spawned: number;
  readonly kills: readonly (string | undefined)[];
  readonly stdout: string;
  readonly stderr: string;
}

const view: DependencyViews = {
  namespace: "ns",
  cacheKey: "e".repeat(64),
  manifestSha256: "c".repeat(64),
  members: ["."],
};

function unavailable(): Promise<never> {
  return Promise.reject(new Error("not used by the check cache"));
}

const linux: Platform = { imageDigest: toolchain.imageDigest, os: "linux", arch: "x64" };

function mount(
  views: DependencyViews | null,
  platform: Platform = linux,
): { readonly dependencies: DependencyPreparer } {
  return { dependencies: preparer(views, platform) };
}

function preparer(views: DependencyViews | null, platform: Platform): DependencyPreparer {
  return {
    platform,
    registryIdentity: "registry",
    registryOrigins: [],
    fetchPermitted: false,
    readInputs: unavailable,
    checkEntry: unavailable,
    discard: unavailable,
    suspend: unavailable,
    fill: unavailable,
    expose: unavailable,
    currentViews: () => views,
  };
}

// The sync inspector drops protected components, so the cache must never key on it.
function syncInspect(): Promise<readonly InspectedEntry[]> {
  return Promise.resolve(workspace);
}

function applier(inspected: Request["workspace"]): { workspaceApplier?: WorkspaceApplier } {
  const base = { inspect: syncInspect, removeEntries: unavailable, installEntries: unavailable };
  if (inspected === null) return { workspaceApplier: base };
  const inspectComplete =
    typeof inspected === "function"
      ? inspected
      : (): Promise<readonly RevalidationRow[]> => Promise.resolve(inspected ?? workspace);
  return { workspaceApplier: { ...base, inspectComplete } };
}

function isolation(unit: FakeBackend["unit"], request: Request): IsolationUnit {
  const base: IsolationUnit = {
    spawn: (spawn) => unit.spawn(spawn),
    kill: (execId) => unit.kill(execId),
    cleanup: () => unit.cleanup(),
  };
  const mounted = request.mount === undefined ? mount(null) : request.mount;
  return { ...base, ...mounted, ...applier(request.workspace) };
}

function options(unit: FakeBackend["unit"], request: Request, out: Uint8Array[][]): ExecOptions {
  const outputMaxBytes = request.outputMaxBytes ?? 1000;
  return {
    unit: isolation(unit, request),
    kind: request.kind ?? "check",
    clock: new FakeClock(),
    signal: request.signal ?? new AbortController().signal,
    limits: { memGiB: 1, cpuPct: 100, pids: 10, timeoutS: 10, outputMaxBytes },
    args: {
      execId: "invocation",
      argv: ["bun", "test"],
      cwd: ".",
      env: Object.entries(request.env ?? { MODE: "ci" }),
      timeoutS: 5,
      outputMaxBytes,
      stdin: null,
    },
    allowedEnv: new Set(["MODE"]),
    isCredentialValue: (value): boolean => value === "hidden value",
    stdout: (bytes): void => {
      out[0]?.push(bytes);
    },
    stderr: (bytes): void => {
      out[1]?.push(bytes);
    },
  };
}

function text(chunks: readonly Uint8Array[] | undefined): string {
  return decoder.decode(Uint8Array.from((chunks ?? []).flatMap((chunk) => [...chunk])));
}

async function check(
  cache: CheckCacheOptions | undefined,
  child: Child = {},
  request: Request = {},
): Promise<Run> {
  const unit = new FakeBackend().unit;
  const out: Uint8Array[][] = [[], []];
  // The child's output is queued before the run starts; a served hit never reads it.
  unit.stdout.controller.enqueue(encoder.encode(child.stdout ?? "pass\n"));
  unit.stderr.controller.enqueue(encoder.encode(child.stderr ?? "log\n"));
  unit.closePipes();
  unit.exit(child.rc ?? 0);
  const result = await runCachedCheck(options(unit, request, out), cache);
  return {
    result,
    spawned: unit.spawns.length,
    kills: [...unit.kills],
    stdout: text(out[0]),
    stderr: text(out[1]),
  };
}

function store(limits = { maxEntries: 8, maxBytes: 1 << 20 }): CheckResultCache {
  return new CheckResultCache(limits);
}

function serve(cache: CheckResultCache, scope = "client-a"): CheckCacheOptions {
  return { cache, mode: "serve", toolchain, scope };
}

function shadow(cache: CheckResultCache, outcomes: ShadowOutcome[]): CheckCacheOptions {
  return {
    cache,
    mode: "shadow",
    toolchain,
    scope: "client-a",
    onShadow: (outcome): void => {
      outcomes.push(outcome);
    },
  };
}

function entry(result: Partial<StreamResult> = {}, stdout = "out"): CachedCheck {
  return {
    result: { rc: 0, secs: 1, cpuS: 0, peakRssKiB: 0, timedOut: false, ...result },
    stdout: encoder.encode(stdout),
    stderr: new Uint8Array(),
  };
}

// Kills: caching by default, so a caller that passes no cache options sees a changed behaviour.
test("without cache options every check runs", async () => {
  expect((await check(undefined)).spawned).toBe(1);
  expect((await check(undefined)).spawned).toBe(1);
});

// Kills: serve mode never looking up or never recording a passing result.
test("serve mode replays a cached pass without running the check", async () => {
  const cache = store();
  const first = await check(serve(cache));
  const second = await check(serve(cache), { stdout: "other\n" });
  expect(first.spawned).toBe(1);
  expect(second.spawned).toBe(0);
  expect(second.result).toEqual(first.result);
  expect([second.stdout, second.stderr]).toEqual(["pass\n", "log\n"]);
});

// Kills: recording a failing check, which would serve a failure as a cached result.
test("a failing check is never recorded", async () => {
  const cache = store();
  await check(serve(cache), { rc: 1 });
  const again = await check(serve(cache), { rc: 1 });
  expect(again.spawned).toBe(1);
  expect(cache.size).toBe(0);
});

// Kills: deriving a key without a client scope.
test("an empty scope disables the cache", async () => {
  const cache = store();
  await check(serve(cache, ""));
  expect((await check(serve(cache, ""))).spawned).toBe(1);
  expect(cache.size).toBe(0);
});

// Kills: a key that omits the input tree, so a changed workspace reuses a stale pass.
test("a different input tree runs the check again", async () => {
  const cache = store();
  await check(serve(cache));
  const edited = [{ ...synced, sha256: "c".repeat(64) }];
  expect((await check(serve(cache), {}, { workspace: edited })).spawned).toBe(1);
});

// Kills: keying on a caller-supplied synced digest, so files an earlier exec changed after sync
// reuse the pass recorded for the synced tree.
test.each<[string, readonly InspectedEntry[]]>([
  ["a written file", [...workspace, { ...synced, path: "b.test.ts" }]],
  ["a deleted file", []],
  ["a touched file", [{ ...synced, mtimeNs: 5_000_000n }]],
])("%s after sync runs the check again", async (_name, changed) => {
  const cache = store();
  await check(serve(cache));
  expect((await check(serve(cache), {}, { workspace: changed })).spawned).toBe(1);
  expect((await check(serve(cache), {}, { workspace: changed })).spawned).toBe(0);
});

// Kills: caching when the unit cannot report the tree the check reads.
test.each<[string, Request["workspace"]]>([
  ["only a sync inspector, which leaves out .git and node_modules", null],
  ["a failing inspector", (): Promise<never> => Promise.reject(new Error("inspect failed"))],
  ["an entry it cannot describe", [...workspace, { path: "fifo", type: "other" }]],
])("a unit with %s disables the cache", async (_name, inspected) => {
  const cache = store();
  await check(serve(cache), {}, { workspace: inspected });
  expect((await check(serve(cache), {}, { workspace: inspected })).spawned).toBe(1);
  expect(cache.size).toBe(0);
});

type Protected = Extract<RevalidationRow, { type: "protected" }>;

function protectedDir(path: string, empty: boolean): Protected {
  return { path, type: "protected", node: "directory", empty };
}

const memberView: DependencyViews = { ...view, members: [".", "packages/a"] };

// Kills: digesting only the sync inspection, which drops .git and node_modules at any depth, so a
// file changed under them reuses the pass recorded before the change.
test.each<[string, RevalidationRow]>([
  ["a .git directory", protectedDir(".git", false)],
  ["an empty .git directory", protectedDir(".git", true)],
  [
    "a nested .git file",
    { path: "packages/a/.git", type: "protected", node: "file", empty: false },
  ],
  ["a non-empty root node_modules", protectedDir("node_modules", false)],
  ["a non-empty member node_modules", protectedDir("packages/a/node_modules", false)],
  ["a node_modules outside every member", protectedDir("packages/b/node_modules", true)],
  [
    "a node_modules symlink",
    { path: "node_modules", type: "protected", node: "symlink", empty: false },
  ],
  ["a differently cased node_modules", protectedDir("Node_Modules", true)],
  ["a hardlinked file", { path: "linked.ts", type: "hardlink" }],
])("a workspace holding %s disables the cache", async (_name, row) => {
  const cache = store();
  const request: Request = { mount: mount(memberView), workspace: [...workspace, row] };
  await check(serve(cache), {}, request);
  expect((await check(serve(cache), {}, request)).spawned).toBe(1);
  expect(cache.size).toBe(0);
});

// Kills: refusing every tree with a dependency mount point, which would leave nothing cacheable.
test("empty dependency mount points at the root and each member are cached", async () => {
  const cache = store();
  const rows = [
    ...workspace,
    protectedDir("node_modules", true),
    protectedDir("packages/a/node_modules", true),
  ];
  const request: Request = { mount: mount(memberView), workspace: rows };
  await check(serve(cache), {}, request);
  expect((await check(serve(cache), {}, request)).spawned).toBe(0);
});

// Kills: leaving the mount points out of the key, so a tree that gains one reuses a pass.
test("a tree that gains a dependency mount point runs the check again", async () => {
  const cache = store();
  const request: Request = { mount: mount(memberView) };
  await check(serve(cache), {}, request);
  const rows = [...workspace, protectedDir("packages/a/node_modules", true)];
  expect((await check(serve(cache), {}, { ...request, workspace: rows })).spawned).toBe(1);
});

// Kills: a key that omits the mounted dependency view, so a lease without prepare reuses a pass.
test.each<[string, Request, Request]>([
  ["a view against a detached one", { mount: mount(view) }, { mount: mount(null) }],
  [
    "two different views",
    { mount: mount(view) },
    { mount: mount({ ...view, cacheKey: "f".repeat(64) }) },
  ],
  [
    "a refill that recorded a different manifest",
    { mount: mount(view) },
    { mount: mount({ ...view, manifestSha256: "f".repeat(64) }) },
  ],
])("%s runs the check again", async (_name, first, second) => {
  const cache = store();
  await check(serve(cache), {}, first);
  expect((await check(serve(cache), {}, first)).spawned).toBe(0);
  expect((await check(serve(cache), {}, second)).spawned).toBe(1);
});

// Kills: keying a mounted view by its prepare inputs alone when no manifest digest was recorded.
test("a mounted view without a recorded manifest digest disables the cache", async () => {
  const cache = store();
  const { namespace, cacheKey, members } = view;
  const request: Request = { mount: mount({ namespace, cacheKey, members }) };
  await check(serve(cache), {}, request);
  expect((await check(serve(cache), {}, request)).spawned).toBe(1);
  expect(cache.size).toBe(0);
});

// Kills: caching when the mounted dependency view cannot be read.
test("an unreadable dependency view disables the cache", async () => {
  const cache = store();
  const dependencies: DependencyPreparer = {
    ...preparer(null, linux),
    currentViews: () => {
      throw new Error("view state lost");
    },
  };
  await check(serve(cache), {}, { mount: { dependencies } });
  expect((await check(serve(cache), {}, { mount: { dependencies } })).spawned).toBe(1);
  expect(cache.size).toBe(0);
});

// Kills: sharing one cache across clients, so one client's transcript is served to another.
test("a different scope runs the check again", async () => {
  const cache = store();
  await check(serve(cache, "client-a"));
  expect((await check(serve(cache, "client-b"))).spawned).toBe(1);
});

// Kills: trusting the caller toolchain on a unit that reports no platform to check it against.
test("a unit without a dependency preparer disables the cache", async () => {
  const cache = store();
  await check(serve(cache), {}, { mount: null });
  expect((await check(serve(cache), {}, { mount: null })).spawned).toBe(1);
  expect(cache.size).toBe(0);
});

// Kills: trusting a caller toolchain that disagrees with the platform the unit reports.
test.each<[string, Platform]>([
  ["image", { imageDigest: "sha256:" + "c".repeat(64), os: "linux", arch: "x64" }],
  ["arch", { imageDigest: toolchain.imageDigest, os: "linux", arch: "arm64" }],
])("a toolchain whose %s disagrees with the unit disables the cache", async (_name, platform) => {
  const cache = store();
  await check(serve(cache), {}, { mount: mount(null, platform) });
  expect((await check(serve(cache), {}, { mount: mount(null, platform) })).spawned).toBe(1);
  expect(cache.size).toBe(0);
});

// Kills: refusing to cache when the unit reports a platform that matches the caller toolchain.
test("a toolchain that matches the unit platform is cached", async () => {
  const cache = store();
  await check(serve(cache), {}, { mount: mount(null) });
  expect((await check(serve(cache), {}, { mount: mount(null) })).spawned).toBe(0);
});

// Kills: a served hit skipping the whole-unit stop a fresh check performs at its end.
test("a served hit stops the whole unit like a fresh check", async () => {
  const cache = store();
  const fresh = await check(serve(cache));
  const served = await check(serve(cache));
  expect(served.spawned).toBe(0);
  expect(served.kills).toStrictEqual(fresh.kills);
  expect(served.kills).toStrictEqual([undefined]);
});

// Kills: replaying a cached pass after the unit could not be stopped.
test("a served hit whose unit stop fails is refused and retires the slot", async () => {
  const cache = store();
  await check(serve(cache));
  const unit = new FakeBackend().unit;
  const out: Uint8Array[][] = [[], []];
  const base = options(unit, {}, out);
  const broken: IsolationUnit = { ...base.unit, kill: () => Promise.reject(new Error("stuck")) };
  const run = await runCachedCheck({ ...base, unit: broken }, serve(cache));
  expect(run).toMatchObject({ ok: false, retireSlot: true });
  expect([unit.spawns.length, text(out[0])]).toEqual([0, ""]);
});

// Kills: caching kinds other than check, whose results are not hermetic.
test("only the check kind is cached", async () => {
  const cache = store();
  await check(serve(cache), {}, { kind: "build" });
  expect((await check(serve(cache), {}, { kind: "build" })).spawned).toBe(1);
  expect(cache.size).toBe(0);
});

function keyFor(env: Readonly<Record<string, string>>, outputMaxBytes = 1000): string {
  return (
    deriveActionKey({
      kind: "check",
      argv: ["bun", "test"],
      cwd: ".",
      env,
      stdin: null,
      limits: { memGiB: 1, cpuPct: 100, pids: 10, timeoutS: 5, outputMaxBytes },
      toolchain,
      inputTreeDigest: tree,
      scope: "client-a",
      dependencies: null,
    }) ?? ""
  );
}

// Kills: serving a cached pass before the executor's environment and quota checks.
test("a request the executor refuses is refused even with a cached pass", async () => {
  const cache = store();
  const env = { MODE: "hidden value" };
  cache.set(keyFor(env), entry());
  expect(cache.size).toBe(1);
  const run = await check(serve(cache), {}, { env });
  expect(run.result.ok).toBe(false);
  expect(run.stdout).toBe("");
});

// Kills: serving a cached pass on a lease that was already aborted.
test("an aborted lease is not served from the cache", async () => {
  const cache = store();
  await check(serve(cache));
  const abort = new AbortController();
  abort.abort("preempted");
  const run = await check(serve(cache), {}, { signal: abort.signal });
  expect(run.result.ok).toBe(false);
  expect(run.stdout).toBe("");
});

// Kills: a queued check that keeps its place for a caller who has gone; or a disconnect that ends
// the lease's other work with it.
test("a check that waits for its inspection stops waiting on a disconnect", async () => {
  const cache = store();
  const lease = new AbortController();
  const disconnect = new AbortController();
  const queued = Promise.withResolvers<undefined>();
  const waiting: InspectionSlot = (signal) => {
    queued.resolve(undefined);
    return new Promise((_resolve, reject) => {
      signal.addEventListener("abort", () => {
        reject(new Error("no longer waiting"));
      });
    });
  };
  const unit = new FakeBackend().unit;
  const run = runCachedCheck(
    options(unit, { signal: lease.signal }, [[], []]),
    { ...serve(cache), inspectionSlot: waiting },
    disconnect.signal,
  );
  await queued.promise;
  disconnect.abort();
  expect((await run).ok).toBe(false);
  expect(unit.spawns).toHaveLength(0);
  expect(lease.signal.aborted).toBe(false);
});

// Kills: recording a transcript whose output was truncated by the output cap.
test("an output-limited run is not recorded", async () => {
  const cache = store();
  const run = await check(serve(cache), { stdout: "0123456789" }, { outputMaxBytes: 4 });
  expect(run.result.outputLimited).toBe(true);
  expect(cache.size).toBe(0);
});

// Kills: keeping a cached pass after a fresh run of the same action could not be recorded.
test("an unrecordable shadow run evicts the cached pass", async () => {
  const cache = store();
  const outcomes: ShadowOutcome[] = [];
  cache.set(keyFor({ MODE: "ci" }, 4), entry({}, "pass"));
  const run = await check(shadow(cache, outcomes), { stdout: "0123456789" }, { outputMaxBytes: 4 });
  expect(run.result.outputLimited).toBe(true);
  expect(outcomes).toEqual(["mismatch"]);
  expect(cache.size).toBe(0);
});

// Kills: shadow mode serving a cached result instead of always running the check.
test("shadow mode always runs and reports miss then match", async () => {
  const cache = store();
  const outcomes: ShadowOutcome[] = [];
  const runs = [await check(shadow(cache, outcomes)), await check(shadow(cache, outcomes))];
  expect(runs.map((run) => run.spawned)).toEqual([1, 1]);
  expect(outcomes).toEqual(["miss", "match"]);
});

// Kills: comparing only the exit status, so changed output reads as a match.
test("shadow mode reports changed output as a mismatch", async () => {
  const cache = store();
  const outcomes: ShadowOutcome[] = [];
  await check(shadow(cache, outcomes));
  await check(shadow(cache, outcomes), { stdout: "changed\n" });
  expect(outcomes).toEqual(["miss", "mismatch"]);
});

// Kills: keeping a cached pass after the same action failed fresh.
test("a fresh failure in shadow mode is a mismatch and evicts the cached pass", async () => {
  const cache = store();
  const outcomes: ShadowOutcome[] = [];
  await check(shadow(cache, outcomes));
  const failed = await check(shadow(cache, outcomes), { rc: 1 });
  expect(failed.result).toMatchObject({ ok: true, result: { rc: 1 } });
  expect(outcomes).toEqual(["miss", "mismatch"]);
  expect(cache.size).toBe(0);
});

// Kills: letting a throwing diagnostic hook lose the exec result or skip the cache update.
test("a throwing shadow hook keeps the result and still updates the cache", async () => {
  const cache = store();
  const throwing: CheckCacheOptions = {
    ...shadow(cache, []),
    onShadow: (): void => {
      throw new Error("metrics down");
    },
  };
  await check(throwing);
  const failed = await check(throwing, { rc: 1 });
  expect(failed.result).toMatchObject({ ok: true, result: { rc: 1 } });
  expect(cache.size).toBe(0);
});

// Kills: storing a failed or timed-out result through the cache API.
test.each<[string, Partial<StreamResult>]>([
  ["non-zero exit", { rc: 2 }],
  ["timeout", { rc: 124, timedOut: true }],
])("the cache refuses a %s", (_name, result) => {
  const cache = store();
  expect(cache.set("key", entry(result))).toBe(false);
  expect(cache.get("key")).toBeUndefined();
});

// Kills: an unbounded entry count.
test("the least recently used entry is evicted beyond the entry limit", () => {
  const cache = store({ maxEntries: 2, maxBytes: 1 << 20 });
  cache.set("a", entry());
  cache.set("b", entry());
  expect(cache.get("a")).toBeDefined();
  cache.set("c", entry());
  expect([cache.get("a"), cache.get("b"), cache.get("c")].map((hit) => hit !== undefined)).toEqual([
    true,
    false,
    true,
  ]);
});

// Kills: an unbounded byte total.
test("entries are evicted to stay within the byte limit", () => {
  const cache = store({ maxEntries: 8, maxBytes: 700 });
  cache.set("a", entry({}, "x".repeat(200)));
  cache.set("b", entry({}, "y".repeat(200)));
  expect(cache.bytes).toBeLessThanOrEqual(700);
  expect(cache.size).toBe(1);
  expect(cache.get("b")).toBeDefined();
});

// Kills: letting a platform the unit does not know yet escape as an error, which would fail the
// exec: the Linux preparer throws until a prepare has read the image's architecture.
test("a unit that cannot name its platform yet runs uncached", async () => {
  const cache = store();
  const outcomes: ShadowOutcome[] = [];
  const dependencies: DependencyPreparer = {
    ...preparer(null, linux),
    get platform(): Platform {
      throw new Error("architecture is unknown");
    },
  };
  const run = await check(shadow(cache, outcomes), {}, { mount: { dependencies } }).catch(
    (error: unknown) => error,
  );
  expect(run).toMatchObject({ result: { ok: true, result: { rc: 0 } }, spawned: 1 });
  expect(outcomes).toEqual([]);
  expect(cache.size).toBe(0);
});

// Kills: storing an entry larger than the whole cache, or evicting everything to make room for it.
test("an entry larger than the byte limit is refused and evicts nothing", () => {
  const cache = store({ maxEntries: 8, maxBytes: 700 });
  cache.set("a", entry());
  expect(cache.set("big", entry({}, "z".repeat(1000)))).toBe(false);
  expect(cache.get("a")).toBeDefined();
});

// Kills: handing out the stored bytes, so a caller's mutation corrupts later hits.
test("a hit is a copy of the stored entry", () => {
  const cache = store();
  cache.set("a", entry());
  const hit = cache.get("a");
  hit?.stdout.fill(0);
  expect(decoder.decode(cache.get("a")?.stdout)).toBe("out");
});

// Kills: accepting zero, negative or fractional limits, which would leave the cache unbounded.
test.each([
  [0, 1],
  [1, 0],
  [1.5, 1],
  [1, -1],
])("limits %d entries and %d bytes are rejected", (maxEntries, maxBytes) => {
  expect(() => new CheckResultCache({ maxEntries, maxBytes })).toThrow(RangeError);
});
