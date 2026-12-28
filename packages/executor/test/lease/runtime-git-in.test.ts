import type { ManifestEntry, SandboxKind } from "@cell/contract";
import type {
  ArchiveEntry,
  BackendProbe,
  GitImportEntry,
  GitImportOutcome,
  InspectedEntry,
  IsolationUnit,
  LeaseState,
  WorkspacePublisher,
} from "@cell/executor";

import { LeaseRuntime } from "@cell/executor";
import { expect, test } from "bun:test";
import { createHash } from "node:crypto";

import { largestStep } from "../workspace/turns.js";

const limits = { memGiB: 1, cpuPct: 100, pids: 16, timeoutS: 10, outputMaxBytes: 100 };
const head = "a".repeat(40);
const body = new Uint8Array(64);
const encoder = new TextEncoder();

function closed(): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller): void {
      controller.close();
    },
  });
}

function file(path: string, text: string, mode = 0o644): GitImportEntry {
  return { path, type: "file", mode, data: encoder.encode(text) };
}

const tree: readonly GitImportEntry[] = [
  { path: "src", type: "directory" },
  file("src/main.ts", "export {};\n"),
  file("run.sh", "#!/bin/sh\n", 0o755),
  { path: "main", type: "symlink", link: "src/main.ts" },
];

type Import = NonNullable<IsolationUnit["gitImport"]>;
type Install = (signal: AbortSignal | undefined) => Promise<void>;

interface Fixture {
  readonly runtime: LeaseRuntime;
  readonly state: LeaseState;
  readonly installed: ArchiveEntry[][];
  readonly removed: string[][];
  readonly published: ManifestEntry[][];
  readonly imports: { head: string; bytes: number }[];
}

function fixture(
  kind: SandboxKind,
  gitImport: Import | undefined,
  install: Install = () => Promise.resolve(),
): Fixture {
  const state: LeaseState = { state: "active", expiresAt: 10_000 };
  const installed: ArchiveEntry[][] = [];
  const removed: string[][] = [];
  const published: ManifestEntry[][] = [];
  const imports: { head: string; bytes: number }[] = [];
  let plans = 0;
  const unit: IsolationUnit = {
    spawn: () =>
      Promise.resolve({
        stdout: closed(),
        stderr: closed(),
        exited: Promise.resolve({ rc: 0, cpuS: 0, peakRssKiB: 0 }),
      }),
    kill: () => Promise.resolve(),
    cleanup: () => Promise.resolve(),
    workspaceApplier: {
      inspect: (): Promise<readonly InspectedEntry[]> => Promise.resolve([]),
      removeEntries(paths): Promise<void> {
        removed.push([...paths]);
        return Promise.resolve();
      },
      installEntries(entries, signal): Promise<void> {
        installed.push([...entries]);
        return install(signal);
      },
    },
    ...(gitImport === undefined
      ? {}
      : {
          gitImport: (
            requested: string,
            bytes: Uint8Array,
            signal?: AbortSignal,
            inUse?: Promise<void>,
          ): Promise<GitImportOutcome> => {
            imports.push({ head: requested, bytes: bytes.byteLength });
            return gitImport(requested, bytes, signal, inUse);
          },
        }),
  };
  const runtime = new LeaseRuntime({
    backend: {
      flavour: "linux-container",
      probe: (): Promise<BackendProbe> => Promise.resolve({ available: true, detail: "ready" }),
      createLease: (): Promise<IsolationUnit> => Promise.resolve(unit),
    },
    leaseId: "lease",
    kind,
    limits,
    workspaceRoot: "/workspace",
    workspace: { origin: "fresh" },
    now: (): number => 0,
    leaseState: (): LeaseState => state,
    nextId: (): string => `plan-${String(++plans)}`,
    publish: (manifest, _lease, leaseState, signal): ReturnType<WorkspacePublisher> => {
      published.push([...manifest]);
      return Promise.resolve({
        commit: (): boolean => !signal.aborted && leaseState().state === "active",
      });
    },
    allowedEnv: new Set<string>(),
    isCredentialValue: (): boolean => false,
  });
  return { runtime, state, installed, removed, published, imports };
}

function accept(entries: readonly GitImportEntry[]): Import {
  return (requested) => Promise.resolve({ ok: true, head: requested, entries });
}

function sha256(text: string): string {
  return createHash("sha256").update(encoder.encode(text)).digest("hex");
}

// Kills: publishing an import outside the workspace synchronization, dropping a mode or link, or
// reporting success without making the workspace ready.
test("a terminal lease imports a bundle's tree into its workspace and becomes ready", async () => {
  const f = fixture("terminal", accept(tree));
  expect(await f.runtime.start()).toMatchObject({ ok: true });
  expect(f.runtime.canGitIn()).toBe(true);
  expect(f.runtime.isReady()).toBe(false);
  expect(await f.runtime.gitIn({ head, body })).toEqual({ ok: true, reply: { head } });
  expect(f.imports).toEqual([{ head, bytes: body.byteLength }]);
  expect(f.runtime.isReady()).toBe(true);
  expect(
    f.installed.flat().map(({ path, type, mode, size, mtime, link, data }) => ({
      path,
      type,
      mode,
      size,
      mtime,
      link,
      text: new TextDecoder().decode(data),
    })),
  ).toEqual([
    { path: "main", type: "symlink", mode: 0, size: 0, mtime: "0", link: "src/main.ts", text: "" },
    {
      path: "run.sh",
      type: "file",
      mode: 0o755,
      size: 10,
      mtime: "0",
      link: undefined,
      text: "#!/bin/sh\n",
    },
    { path: "src", type: "directory", mode: 0o755, size: 0, mtime: "0", link: undefined, text: "" },
    {
      path: "src/main.ts",
      type: "file",
      mode: 0o644,
      size: 11,
      mtime: "0",
      link: undefined,
      text: "export {};\n",
    },
  ]);
  expect(f.published.at(-1)).toContainEqual({
    path: "src/main.ts",
    type: "file",
    size: 11,
    mode: 0o644,
    mtime: 0,
    sha256: sha256("export {};\n"),
  });
});

// Kills: reporting a refused bundle as success, or dropping the importer's specific reason.
test("a refused bundle surfaces its reason and leaves the workspace untouched", async () => {
  const f = fixture("terminal", () => Promise.resolve({ ok: false, reason: "bundle-ref" }));
  expect(await f.runtime.start()).toMatchObject({ ok: true });
  expect(await f.runtime.gitIn({ head, body })).toEqual({
    ok: false,
    error: { code: "reject", sshExit: 65, message: "Git bundle refused: bundle-ref" },
  });
  expect(f.installed).toEqual([]);
  expect(f.published).toEqual([]);
  expect(f.runtime.isReady()).toBe(false);
});

// Kills: an importer that could not run reported as a refusal of the client's bundle.
test("an importer that cannot run is reported unavailable", async () => {
  const f = fixture("scratch", () => Promise.resolve({ ok: false, reason: "unavailable" }));
  expect(await f.runtime.start()).toMatchObject({ ok: true });
  expect(await f.runtime.gitIn({ head, body })).toMatchObject({
    ok: false,
    error: { code: "unavailable", sshExit: 69 },
  });
  expect(f.installed).toEqual([]);
});

// Kills: echoing a reason that is not a short printable code onto the client's error line.
test("a refusal reason that is not a plain code is not echoed", async () => {
  const f = fixture("terminal", () => Promise.resolve({ ok: false, reason: "Bad\nReason@@" }));
  expect(await f.runtime.start()).toMatchObject({ ok: true });
  expect(await f.runtime.gitIn({ head, body })).toEqual({
    ok: false,
    error: { code: "reject", sshExit: 65, message: "Git bundle refused" },
  });
});

// Kills: offering git-in for a sync kind, or for a unit that has no hardened importer.
test.each([
  ["check", true],
  ["build", true],
  ["terminal", false],
] satisfies [SandboxKind, boolean][])(
  "a %s lease with importer %p cannot import",
  async (kind, importer) => {
    const f = fixture(kind, importer ? accept(tree) : undefined);
    expect(await f.runtime.start()).toMatchObject({ ok: true });
    expect(f.runtime.canGitIn()).toBe(false);
    expect(await f.runtime.gitIn({ head, body })).toMatchObject({
      ok: false,
      error: { code: "unavailable" },
    });
    expect(f.imports).toEqual([]);
    expect(f.installed).toEqual([]);
  },
);

// Kills: re-uploading unchanged entries on a later import, leaving deleted entries behind, or
// finishing the changed file's kept directory with anything but its imported mode and mtime 0.
test("a second import installs only what changed and removes what is gone", async () => {
  let entries = tree;
  const f = fixture("terminal", (requested) =>
    Promise.resolve({ ok: true, head: requested, entries }),
  );
  expect(await f.runtime.start()).toMatchObject({ ok: true });
  expect(await f.runtime.gitIn({ head, body })).toMatchObject({ ok: true });
  entries = [{ path: "src", type: "directory" }, file("src/main.ts", "export const a = 1;\n")];
  const next = "b".repeat(40);
  expect(await f.runtime.gitIn({ head: next, body })).toEqual({ ok: true, reply: { head: next } });
  // The kept "src" arrives only as the header-only entry that finishes its listing's mtime.
  expect(f.installed.at(-1)?.map(({ path }) => path)).toEqual(["src", "src/main.ts"]);
  expect(f.installed.at(-1)?.[0]).toEqual({
    path: "src",
    type: "directory",
    size: 0,
    mtime: "0.000",
    mode: 0o755,
    data: new Uint8Array(),
    sparse: false,
  });
  expect(f.removed.at(-1)).toEqual(["main", "run.sh"]);
  expect(f.runtime.isReady()).toBe(true);
});

// Kills: publishing an import into a lease that ended while the importer ran.
test("a lease that ends during the import publishes nothing", async () => {
  const hold = Promise.withResolvers<GitImportOutcome>();
  const f = fixture("terminal", () => hold.promise);
  expect(await f.runtime.start()).toMatchObject({ ok: true });
  const importing = f.runtime.gitIn({ head, body });
  await Bun.sleep(0);
  f.state.state = "released";
  hold.resolve({ ok: true, head, entries: tree });
  expect(await importing).toMatchObject({ ok: false, error: { code: "lease_invalid" } });
  expect(f.installed).toEqual([]);
  expect(f.published).toEqual([]);
});

// Kills: letting an import run beside another workspace operation.
test("an import in flight refuses a second import", async () => {
  const hold = Promise.withResolvers<GitImportOutcome>();
  const f = fixture("terminal", () => hold.promise);
  expect(await f.runtime.start()).toMatchObject({ ok: true });
  const importing = f.runtime.gitIn({ head, body });
  expect(await f.runtime.gitIn({ head, body })).toMatchObject({
    ok: false,
    error: { code: "unavailable" },
  });
  hold.resolve({ ok: true, head, entries: tree });
  expect(await importing).toEqual({ ok: true, reply: { head } });
  expect(f.imports).toHaveLength(1);
});

// Kills: a git-in kind accepting a client sync its grant can never carry.
test.each(["terminal", "scratch"] satisfies SandboxKind[])(
  "a %s lease refuses sync-plan and sync-apply",
  async (kind) => {
    const f = fixture(kind, accept(tree));
    expect(await f.runtime.start()).toMatchObject({ ok: true });
    expect(await f.runtime.syncPlan([])).toMatchObject({
      ok: false,
      error: { code: "unavailable" },
    });
    expect(await f.runtime.syncApply({ planId: "plan-1", bytes: 0, entries: [] })).toMatchObject({
      ok: false,
      error: { code: "unavailable" },
    });
    expect(f.published).toEqual([]);
  },
);

// Kills: an import that ignores the lease's end, so a release waits for the importer to finish.
test.each(["released", "expired", "preempted"] as const)(
  "a lease %s during the import aborts the importer",
  async (reason) => {
    const signals: AbortSignal[] = [];
    const f = fixture("terminal", (_requested, _bytes, signal) => {
      if (signal !== undefined) signals.push(signal);
      // An importer that only ever ends when it is aborted.
      return new Promise((resolve) => {
        signal?.addEventListener("abort", () => {
          resolve({ ok: false, reason: "unavailable" });
        });
      });
    });
    expect(await f.runtime.start()).toMatchObject({ ok: true });
    const importing = f.runtime.gitIn({ head, body });
    await Bun.sleep(0);
    expect(signals).toHaveLength(1);
    f.state.state = reason;
    await f.runtime.terminate(reason);
    expect(signals[0]?.aborted).toBe(true);
    expect(await importing).toMatchObject({ ok: false });
    expect(f.installed).toEqual([]);
  },
);

// Kills: a node that goes on hashing or validating an imported tree after its lease ended, or
// that installs the part it had finished; or a release that waits for all of that work.
test.each([2, 24, 40])(
  "a lease released %p turns into publishing an import installs nothing",
  async (turn) => {
    const data = new Uint8Array(16 * 1024 * 1024);
    const f = fixture("terminal", accept([{ path: "a", type: "file", mode: 0o644, data }]));
    expect(await f.runtime.start()).toMatchObject({ ok: true });
    let settled = false;
    const importing = f.runtime.gitIn({ head, body }).finally(() => {
      settled = true;
    });
    const turns = async (total: number): Promise<void> => {
      for (let count = 0; count < total; count += 1)
        await new Promise((resolve) => setImmediate(resolve));
    };
    await turns(turn);
    expect(settled).toBe(false);
    f.state.state = "released";
    const closing = f.runtime.terminate("released");
    // The work ends at its next yield, not after the megabytes that were left.
    await turns(3);
    expect(settled).toBe(true);
    await closing;
    expect(await importing).toMatchObject({ ok: false, error: { code: "lease_invalid" } });
    expect(f.installed).toEqual([]);
    expect(f.published).toEqual([]);
  },
);

// Kills: copying an imported tree in one synchronous step before it is installed.
test("an import installs the importer's own bytes without copying them", async () => {
  const f = fixture("terminal", accept(tree));
  expect(await f.runtime.start()).toMatchObject({ ok: true });
  expect(await f.runtime.gitIn({ head, body })).toMatchObject({ ok: true });
  const source = tree.find((entry) => entry.path === "run.sh");
  const installed = f.installed.flat().find((entry) => entry.path === "run.sh");
  expect(source?.type === "file" && installed?.data === source.data).toBe(true);
});

// Kills: hashing a large imported tree in one synchronous pass that blocks every other lease.
test("hashing a large import yields the event loop between files", async () => {
  const large = (path: string): GitImportEntry => ({
    path,
    type: "file",
    mode: 0o644,
    data: new Uint8Array(9 * 1024 * 1024),
  });
  const f = fixture("terminal", (requested) =>
    Promise.resolve({ ok: true, head: requested, entries: [large("a"), large("b")] }),
  );
  expect(await f.runtime.start()).toMatchObject({ ok: true });
  const order: string[] = [];
  const ticked = Promise.withResolvers<undefined>();
  // Queued before the import starts; it runs first only if the hashing yields the event loop.
  setImmediate(() => {
    order.push("tick");
    ticked.resolve(undefined);
  });
  expect(await f.runtime.gitIn({ head, body })).toMatchObject({ ok: true });
  order.push("imported");
  await ticked.promise;
  expect(order).toEqual(["tick", "imported"]);
});

/** Accepts `entries` and records whether the runtime has said that it is done with them. */
function watched(entries: readonly GitImportEntry[]): { accept: Import; done: () => number } {
  let done = 0;
  return {
    accept: (requested, _bytes, _signal, inUse): Promise<GitImportOutcome> => {
      void inUse?.then(() => {
        done += 1;
      });
      return Promise.resolve({ ok: true, head: requested, entries });
    },
    done: (): number => done,
  };
}

// Kills: telling the importer that its entries are done with once it has returned them, or never.
test("an import's entries stay in use until they are published", async () => {
  const { accept: importer, done } = watched(tree);
  const reached = Promise.withResolvers<undefined>();
  const hold = Promise.withResolvers<undefined>();
  const f = fixture("terminal", importer, async () => {
    reached.resolve(undefined);
    await hold.promise;
  });
  expect(await f.runtime.start()).toMatchObject({ ok: true });
  const importing = f.runtime.gitIn({ head, body });
  await reached.promise;
  await Bun.sleep(5);
  expect(done()).toBe(0);
  hold.resolve(undefined);
  expect(await importing).toMatchObject({ ok: true });
  expect(done()).toBe(1);
});

// Kills: keeping an import's entries in use after their publication failed, at whichever step.
test.each([
  ["whose install fails", tree],
  ["whose tree is refused", [file("a/../b", "x")]],
])("an import %s is done with its entries", async (_name, entries) => {
  const { accept: importer, done } = watched(entries);
  const f = fixture("terminal", importer, () => Promise.reject(new Error("install failed")));
  expect(await f.runtime.start()).toMatchObject({ ok: true });
  expect(await f.runtime.gitIn({ head, body })).toMatchObject({ ok: false });
  expect(done()).toBe(1);
});

// Kills: keeping the entries of an import in use when its lease ended before they were published.
test("an import whose lease ended first is done with its entries", async () => {
  const { accept: importer, done } = watched(tree);
  const f = fixture("terminal", (...args) => {
    f.state.state = "released";
    return importer(...args);
  });
  expect(await f.runtime.start()).toMatchObject({ ok: true });
  expect(await f.runtime.gitIn({ head, body })).toMatchObject({ ok: false });
  expect(f.installed).toEqual([]);
  expect(done()).toBe(1);
});

// Kills: calling the entries done with at the lease's end while an install still reads them, or
// making the lease's end wait for that install, which its cleanup may be what ends.
test.each(["finishes", "fails"])(
  "a lease's end leaves entries in use until a late install %s",
  async (end) => {
    const { accept: importer, done } = watched(tree);
    const reached = Promise.withResolvers<undefined>();
    const hold = Promise.withResolvers<undefined>();
    const f = fixture("terminal", importer, async () => {
      reached.resolve(undefined);
      await hold.promise;
    });
    expect(await f.runtime.start()).toMatchObject({ ok: true });
    const importing = f.runtime.gitIn({ head, body });
    await reached.promise;
    f.state.state = "released";
    await f.runtime.terminate("released");
    expect(await importing).toMatchObject({ ok: false, error: { code: "lease_invalid" } });
    await Bun.sleep(5);
    expect(done()).toBe(0);
    if (end === "fails") hold.reject(new Error("install failed"));
    else hold.resolve(undefined);
    await Bun.sleep(5);
    expect(done()).toBe(1);
  },
);

// Kills: taking the entries of the largest import from its archive in one step.
test("an import of the largest tree yields at a bounded interval", async () => {
  const largest = 100_000;
  const directories = Array.from({ length: largest }, (_, index): GitImportEntry => {
    return { path: `d${String(index)}`, type: "directory" };
  });
  const f = fixture("terminal", accept(directories));
  expect(await f.runtime.start()).toMatchObject({ ok: true });
  const step = await largestStep(async () => {
    expect(await f.runtime.gitIn({ head, body })).toEqual({ ok: true, reply: { head } });
  });
  expect(step).toBeLessThan(largest / 2);
  expect(f.installed.flat()).toHaveLength(largest);
}, 60_000);
