import type { DependencyFetchRequest } from "@cell/backends";

import { expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { type CommandRequest, type CommandResult, runPodmanProcess } from "#linux-backend";

import {
  dependencyHarness,
  type Fixture,
  inputs,
  openLease,
  relax,
  signal,
  tuple,
  writeModules,
} from "./dependency-fixtures.js";
import { cleanup, limits, rejectionReason } from "./harness.js";

type Lease = Awaited<ReturnType<typeof openLease>>;

interface Hooks {
  /** Called as each dependency helper starts, before it runs. */
  onHelper: (action: string) => void;
  /** The fill's fetch, after it writes the prepared tree. */
  onFetch: (request: DependencyFetchRequest) => Promise<void>;
}

interface Closing {
  readonly state: Fixture;
  readonly lease: Lease;
  /** The dependency helper actions run so far, in order. */
  readonly helpers: string[];
  readonly hooks: Hooks;
}

/** The action of a dependency helper run from source, which is the argument after its script. */
function helperAction(request: CommandRequest): string | undefined {
  const at = request.argv.findIndex((arg) => arg.endsWith("/dependency-helper.ts"));
  return at === -1 ? undefined : request.argv[at + 1];
}

/** A lease whose dependency helpers and fetch report to the test as they run. */
async function closing(): Promise<Closing> {
  const helpers: string[] = [];
  const hooks: Hooks = {
    onHelper: (): void => undefined,
    onFetch: (): Promise<void> => Promise.resolve(),
  };
  const run = async (request: CommandRequest): Promise<CommandResult> => {
    const action = helperAction(request);
    if (action !== undefined) {
      helpers.push(action);
      hooks.onHelper(action);
    }
    return await runPodmanProcess(request);
  };
  const state = await dependencyHarness({
    internals: { run },
    dependencyOptions: {
      dependencyFetcher: async (request) => {
        await writeModules(request.staging);
        await hooks.onFetch(request);
        return { ok: true };
      },
    },
  });
  return { state, lease: await openLease(state), helpers, hooks };
}

/** Closes the lease handle at once, leaving its release to run on. */
function closeNow(lease: Lease): void {
  void lease.unit.cleanup().catch(() => undefined);
}

/** Fills the cache entry for `tuple` and returns its manifest digest. */
async function fillEntry({ lease }: Closing): Promise<string> {
  await lease.dependencies.suspend();
  const result = await lease.dependencies.fill(tuple, inputs, signal);
  if (!result.ok) throw new Error(result.detail);
  return result.manifestSha256;
}

async function clean({ state }: Pick<Closing, "state">): Promise<void> {
  await relax(join(state.root, "dependency-cache"));
  await cleanup(state.root);
}

// Kills: decoding the inputs a helper read after the lease closed instead of refusing them.
test("inputs read while the lease closes are refused", async () => {
  const fixture = await closing();
  try {
    const { lease } = fixture;
    await writeFile(join(lease.workspace, "bun.lock"), inputs.lockfile.bytes);
    await writeFile(join(lease.workspace, "package.json"), inputs.rootManifest);
    fixture.hooks.onHelper = (action): void => {
      if (action === "inputs") closeNow(lease);
    };
    expect(await rejectionReason(lease.dependencies.readInputs(signal))).toBe(
      "Error: isolation lease is closed",
    );
    expect(fixture.helpers).toEqual(["inputs"]);
  } finally {
    await clean(fixture);
  }
});

// Kills: reporting a cache check of a lease that closed while the check ran.
test("a cache check that finds an unsafe cache while the lease closes is refused", async () => {
  const fixture = await closing();
  try {
    const entries = join(fixture.state.root, "dependency-cache", "entries");
    await mkdir(entries, { recursive: true });
    await chmod(entries, 0o755);
    const check = fixture.lease.dependencies.checkEntry(tuple, "0".repeat(64), "fast");
    closeNow(fixture.lease);
    expect(await rejectionReason(check)).toBe("Error: isolation lease is closed");
  } finally {
    await clean(fixture);
  }
});

// Kills: running the verify helper for a lease that closed during the fast check.
test("a cache check for a lease closed during its fast check never verifies", async () => {
  const fixture = await closing();
  try {
    const manifest = await fillEntry(fixture);
    const check = fixture.lease.dependencies.checkEntry(tuple, manifest, "full");
    closeNow(fixture.lease);
    expect(await rejectionReason(check)).toBe("Error: isolation lease is closed");
    expect(fixture.helpers).not.toContain("verify");
  } finally {
    await clean(fixture);
  }
});

// Kills: recording a verification that outlived its lease, which lets a later fast check of another
// lease skip the full verify.
test("a verification that outlived its lease is not remembered", async () => {
  const fixture = await closing();
  try {
    const manifest = await fillEntry(fixture);
    fixture.hooks.onHelper = (action): void => {
      if (action === "verify") closeNow(fixture.lease);
    };
    const check = fixture.lease.dependencies.checkEntry(tuple, manifest, "full");
    expect(await rejectionReason(check)).toBe("Error: isolation lease is closed");
    fixture.hooks.onHelper = (): void => undefined;
    const next = await openLease(fixture.state, "next-lease");
    expect(await next.dependencies.checkEntry(tuple, manifest, "fast")).toBe("valid");
    expect(fixture.helpers.filter((action) => action === "verify")).toHaveLength(2);
  } finally {
    await clean(fixture);
  }
});

// Kills: reporting a discard that outlived its lease as done.
test("a discard that outlived its lease is refused", async () => {
  const fixture = await closing();
  try {
    await fillEntry(fixture);
    fixture.hooks.onHelper = (action): void => {
      if (action === "discard") closeNow(fixture.lease);
    };
    expect(await rejectionReason(fixture.lease.dependencies.discard(tuple))).toBe(
      "Error: isolation lease is closed",
    );
    expect(fixture.helpers).toContain("discard");
  } finally {
    await clean(fixture);
  }
});

// Kills: running the discard helper for a lease that closed before the cache layout was read.
test("a discard for a lease closed before its helper runs moves nothing", async () => {
  const fixture = await closing();
  try {
    const manifest = await fillEntry(fixture);
    const discard = fixture.lease.dependencies.discard(tuple);
    closeNow(fixture.lease);
    expect(await rejectionReason(discard)).toBe("Error: isolation lease is closed");
    expect(fixture.helpers).not.toContain("discard");
    const next = await openLease(fixture.state, "next-lease");
    expect(await next.dependencies.checkEntry(tuple, manifest, "full")).toBe("valid");
  } finally {
    await clean(fixture);
  }
});

// Kills: reporting a fill whose lease was released during the fetch as unavailable, or as anything
// but stopped.
test("a fill whose lease was released during the fetch is reported as stopped", async () => {
  const fixture = await closing();
  try {
    await fixture.lease.dependencies.suspend();
    fixture.hooks.onFetch = async (): Promise<void> => {
      await fixture.lease.unit.cleanup();
    };
    expect(await fixture.lease.dependencies.fill(tuple, inputs, signal)).toEqual({
      ok: false,
      reason: "aborted",
      detail: "Dependency fill was aborted",
    });
    expect(fixture.helpers).not.toContain("publish");
  } finally {
    await clean(fixture);
  }
});

// Kills: publishing a fill of a released lease because a same-id successor is suspended for its
// own prepare.
test("a fill of a released lease does not publish into its successor's prepare", async () => {
  const fixture = await closing();
  try {
    await fixture.lease.dependencies.suspend();
    let successor: Promise<unknown> | undefined;
    fixture.hooks.onFetch = async (): Promise<void> => {
      await fixture.lease.unit.cleanup();
      successor = fixture.state.backend
        .createLease({
          leaseId: "dependency-lease",
          kind: "check",
          limits,
          workspaceRoot: fixture.lease.workspace,
        })
        .then(async ({ dependencies }) => {
          if (dependencies === undefined) throw new Error("missing dependency preparer");
          await dependencies.suspend();
        });
      await successor;
    };
    const outcome = await fixture.lease.dependencies.fill(tuple, inputs, signal);
    expect(await rejectionReason(successor ?? Promise.reject(new Error("no successor")))).toBe(
      "resolved",
    );
    expect(outcome).toMatchObject({ ok: false, reason: "aborted" });
    expect(fixture.helpers).not.toContain("publish");
  } finally {
    await clean(fixture);
  }
});

// Kills: returning a publish that outlived its lease as a filled entry.
test("a fill whose lease closed during its publish is not reported as filled", async () => {
  const fixture = await closing();
  try {
    await fixture.lease.dependencies.suspend();
    fixture.hooks.onHelper = (action): void => {
      if (action === "publish") closeNow(fixture.lease);
    };
    expect(await fixture.lease.dependencies.fill(tuple, inputs, signal)).toMatchObject({
      ok: false,
    });
    expect(fixture.helpers).toContain("publish");
  } finally {
    await clean(fixture);
  }
});

async function waitForFile(path: string): Promise<void> {
  const end = Date.now() + 5_000;
  while (!(await Bun.file(path).exists())) {
    if (Date.now() >= end) throw new Error(`fake Podman did not reach ${path}`);
    await Bun.sleep(20);
  }
}

// Kills: handing the fetch unit a generation check that always passes, so a fetch that outlived its
// lease takes a same-id successor suspended for its own prepare as its own and is not stopped.
test("a fetch that outlived its lease stops and leaves its successor's fetch unit alone", async () => {
  const control = await mkdtemp("/tmp/cfu-");
  const state = await dependencyHarness({
    dependencyOptions: { dependencyFetchControlRoot: control },
  });
  try {
    const old = await openLease(state);
    await old.dependencies.suspend();
    await writeFile(join(state.root, "fetch-start-block"), "");
    const stale = old.dependencies.fill(tuple, inputs, signal);
    await waitForFile(join(state.root, "fetch-started"));
    await old.unit.cleanup();
    const successor = await state.backend.createLease({
      leaseId: "dependency-lease",
      kind: "check",
      limits,
      workspaceRoot: old.workspace,
    });
    if (successor.dependencies === undefined) throw new Error("missing dependency preparer");
    await successor.dependencies.suspend();
    const before = (await readFile(state.argvLog, "utf8")).length;
    await writeFile(join(state.root, "fetch-start-release"), "");
    expect(await stale).toMatchObject({ ok: false, reason: "aborted" });
    expect((await readFile(state.argvLog, "utf8")).slice(before)).not.toContain(
      "cell.fetch-dependency-lease",
    );
    expect(await rejectionReason(successor.cleanup())).toBe("resolved");
  } finally {
    await writeFile(join(state.root, "fetch-start-release"), "");
    await cleanup(control);
    await clean({ state });
  }
});
