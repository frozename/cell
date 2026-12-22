import type { Stats } from "node:fs";

import { expect, spyOn, test } from "bun:test";
import { createHash } from "node:crypto";
import { once } from "node:events";
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { connect, Server } from "node:net";
import { join } from "node:path";

import {
  type CommandResult,
  fetchBunfig,
  fetchDriverSource,
  podmanFetchArgv,
  runPodmanProcess,
} from "#linux-backend";

import { encoder, registry, signal } from "./dependency-fixtures.js";
import { fake, leaseId, name, request, storeMarker } from "./fetch-unit-fixture.js";
import { limits, rejectionReason } from "./harness.js";

const mode = ({ mode: bits }: Stats): number => bits & 0o7777;

// Kills: running without the proxy, wrong control-file modes, or leaking the control dir.
test("fetch creates one isolated unit with live per-fill proxy files", async () => {
  const f = await fake({
    async onCreate(control) {
      expect(mode(await lstat(control))).toBe(0o755);
      expect((await readdir(control)).sort()).toEqual([
        "bunfig.toml",
        "driver.js",
        "proxy.sock",
        "scratch.json",
        storeMarker,
      ]);
      for (const [name, expected] of [
        ["driver.js", fetchDriverSource()],
        ["bunfig.toml", fetchBunfig(registry)],
      ] as const) {
        const path = join(control, name);
        expect(mode(await lstat(path))).toBe(0o444);
        expect(await readFile(path, "utf8")).toBe(expected);
      }
      const socket = await lstat(join(control, "proxy.sock"));
      expect(socket.isSocket()).toBe(true);
      expect(mode(socket)).toBe(0o666);
    },
  });
  try {
    await f.unit.ready(f.lease);
    expect(mode(await lstat(f.controlRoot))).toBe(0o700);
    expect(await f.unit.fetch(request, f.lease)).toEqual({ ok: true });
    expect(f.lifecycle).toEqual(["ps", "begin", "rm", "create", "start", "inspect", "end", "rm"]);
    // The unit's two tmpfs volumes exist before the unit is created.
    expect(f.volumes.map((argv) => [argv[1], argv.at(-1)])).toEqual([
      ["create", `${name}-tmp`],
      ["create", `${name}-home`],
    ]);
    const create = f.calls[2];
    const control = create?.argv
      .find((arg) => arg.endsWith(":/cell/ctl:ro,nosuid,nodev,noexec"))
      ?.split(":")[0];
    if (control === undefined) throw new Error("control bind missing");
    expect(create?.argv).toEqual(
      podmanFetchArgv({ ...request, cgroupParent: "fixture.slice", control }),
    );
    expect(create?.signal).toBe(signal);
    expect(f.calls[3]).toEqual({
      argv: ["start", "--attach", name],
      env: {},
      timeoutMs: 12345,
      outputMaxBytes: 65_536,
      signal,
    });
    expect(f.calls[4]?.argv).toEqual([
      "inspect",
      "--type",
      "container",
      "--format",
      "{{json .State}}",
      name,
    ]);
    expect(await readdir(f.controlRoot)).toEqual([]);
  } finally {
    await f.clean();
  }
});

// Kills: quarantining node-side start failures, or not quarantining failed builds.
test.each([
  ["nonzero exit", { state: { ExitCode: 1 } }, "build_failed"],
  ["OOM", { state: { OOMKilled: true, ExitCode: 137 } }, "build_failed"],
  [
    "timeout",
    { onStart: (): Promise<Partial<CommandResult>> => Promise.resolve({ timedOut: true }) },
    "build_failed",
  ],
  ["create failure", { createCode: 125 }, "unavailable"],
  ["never started", { state: { Status: "created" } }, "unavailable"],
  ["state error", { state: { Error: "fixture" } }, "unavailable"],
  ["missing timestamp", { state: { StartedAt: "0001-01-01T00:00:00Z" } }, "unavailable"],
  ["inspect failure", { inspectCode: 125 }, "unavailable"],
  ["driver start failure", { state: { ExitCode: 86 } }, "unavailable"],
  ["clean exit", {}, "ok"],
] as const)(
  "classifies %s and always removes the unit and control directory",
  async (_case, script, expected) => {
    const f = await fake(script);
    try {
      const outcome = await f.unit.fetch(request, f.lease);
      expect(outcome.ok ? "ok" : outcome.reason).toBe(expected);
      expect(f.lifecycle.slice(-2)).toEqual(["end", "rm"]);
      expect(await readdir(f.controlRoot)).toEqual([]);
    } finally {
      await f.clean();
    }
  },
);

// Kills: serving a fetch whose driver found /tmp or /home/sandbox other than the bounded tmpfs it
// was given, or leaving the lease admitted after it.
test("a driver that cannot prove its scratch mounts retires the lease", async () => {
  const f = await fake({ state: { ExitCode: 87 } });
  try {
    expect(await rejectionReason(f.unit.fetch(request, f.lease))).toBe(
      "Error: slot must be retired: dependency fetch scratch mounts could not be proven",
    );
    expect(f.retired).toEqual([leaseId]);
    expect(f.lifecycle.slice(-2)).toEqual(["end", "rm"]);
    expect(await readdir(f.controlRoot)).toEqual([]);
  } finally {
    await f.clean();
  }
});

// Kills: classifying cancellation or timeout before inspecting a scratch-unproven exit.
test.each(["abort", "abort rejection", "deadline"])(
  "scratch retirement wins over a concurrent %s",
  async (race) => {
    const abort = new AbortController();
    const f = await fake({
      state: { ExitCode: 87 },
      onStart: (): Promise<Partial<CommandResult>> => {
        if (race === "deadline") return Promise.resolve({ code: 124, timedOut: true });
        abort.abort();
        if (race === "abort rejection") return Promise.reject(new Error("attachment stopped"));
        return Promise.resolve({ code: 87 });
      },
    });
    try {
      expect(
        await rejectionReason(f.unit.fetch({ ...request, signal: abort.signal }, f.lease)),
      ).toContain("slot must be retired: dependency fetch scratch mounts could not be proven");
      expect(f.retired).toEqual([leaseId]);
      expect(f.lifecycle).toContain("inspect");
    } finally {
      await f.clean();
    }
  },
);

// Kills: a driver that checks caps other than the volumes the fetch unit was created with.
test("the driver's scratch expectations are the fetch unit's volume caps", async () => {
  let written: unknown;
  const f = await fake({
    async onCreate(control) {
      written = JSON.parse(await readFile(join(control, "scratch.json"), "utf8"));
      expect(mode(await lstat(join(control, "scratch.json")))).toBe(0o444);
    },
  });
  try {
    const capped = { ...request, limits: { ...limits, diskGiB: 0.001, inodes: 4096 } };
    expect(await f.unit.fetch(capped, f.lease)).toEqual({ ok: true });
    expect(written).toEqual([
      { bytes: 589_824, inodes: 2048 },
      { bytes: 589_824, inodes: 2048 },
    ]);
    expect(f.volumes.find((argv) => argv[1] === "create")).toContain(
      "o=uid=0,gid=0,mode=1777,noexec,nosuid,nodev,size=589824,nr_inodes=2048",
    );
    written = undefined;
    expect(await f.unit.fetch(request, f.lease)).toEqual({ ok: true });
    expect(written).toEqual([
      { bytes: null, inodes: null },
      { bytes: null, inodes: null },
    ]);
  } finally {
    await f.clean();
  }
});

// Kills: running-unit-accepted and negative-exit-accepted.
test.each([{ Status: "running" }, { Status: "paused" }, { ExitCode: -1 }] as const)(
  "rejects nonterminal fetch state %j",
  async (state) => {
    const f = await fake({ state });
    try {
      expect(await f.unit.fetch(request, f.lease)).toMatchObject({
        ok: false,
        reason: "unavailable",
      });
      expect(f.lifecycle.slice(-2)).toEqual(["end", "rm"]);
    } finally {
      await f.clean();
    }
  },
);

// Kills: discarding attached stderr or including its prefix instead of a bounded tail.
test("failed installs retain the bounded stderr tail from start --attach", async () => {
  const diagnostic = "Module not found '/cell/ctl/driver.js'";
  const f = await fake({
    state: { ExitCode: 1 },
    onStart: () =>
      Promise.resolve({
        code: 1,
        stderr: encoder.encode(
          "discard this prefix\n" + "x".repeat(8192) + "\n" + diagnostic + "\n",
        ),
      }),
  });
  try {
    const failed = await f.unit.fetch(request, f.lease);
    expect(failed).toMatchObject({ ok: false, reason: "build_failed" });
    if (failed.ok) throw new Error("expected a failed install");
    expect(failed.detail).toEndWith(diagnostic);
    expect(failed.detail).not.toContain("discard this prefix");
    expect(failed.detail.length).toBeLessThan(4300);
  } finally {
    await f.clean();
  }
});

// Kills: unsanitized stderr, a broken tail boundary, or a multiline diagnostic.
test("install failure retains at most 4096 printable ASCII diagnostic bytes", async () => {
  const suffix = "left\r\n\tright\u007f";
  const body = "x".repeat(4096 - 1 - suffix.length);
  const f = await fake({
    state: { ExitCode: 1 },
    onStart: () =>
      Promise.resolve({
        code: 1,
        stderr: encoder.encode("discard é" + body + suffix + "\r\n"),
      }),
  });
  try {
    const failed = await f.unit.fetch(request, f.lease);
    if (failed.ok) throw new Error("expected a failed install");
    expect(failed.reason).toBe("build_failed");
    expect(failed.detail.split("\n")).toEqual([
      "Dependency fetch exited with code 1 (proxy denied 0, upstream failures 0, internal errors 0)",
      "?" + body + "left???right?",
    ]);
  } finally {
    await f.clean();
  }
});

// Kills: quarantining a nonzero exit caused by an internal proxy defect.
test("proxy internal errors make a nonzero exit unavailable without quarantine", async () => {
  let socketPath = "";
  const f = await fake({
    state: { ExitCode: 1 },
    onCreate: (control) => {
      socketPath = join(control, "proxy.sock");
      return Promise.resolve();
    },
    async onStart() {
      const client = connect(socketPath);
      await once(client, "connect");
      const parse = spyOn(URL, "parse").mockImplementationOnce(() => {
        throw new Error("fixture proxy defect");
      });
      try {
        client.write("CONNECT registry.example:443 HTTP/1.1\r\n\r\n");
        expect(await new Response(client).text()).toStartWith("HTTP/1.1 500 ");
      } finally {
        parse.mockRestore();
        client.destroy();
      }
      return { code: 1 };
    },
  });
  try {
    expect(await f.unit.fetch(request, f.lease)).toEqual({
      ok: false,
      reason: "unavailable",
      detail: "Dependency fetch unit unavailable",
    });
    expect(f.lifecycle).toContain("inspect");
  } finally {
    await f.clean();
  }
});

// Kills: returning before the fetch unit is proven gone after lease termination.
test("abort while attached takes precedence over a killed exit", async () => {
  const abort = new AbortController();
  const started = Promise.withResolvers<undefined>();
  const f = await fake({
    onStart: async () => {
      const cancelled = Promise.withResolvers<undefined>();
      abort.signal.addEventListener(
        "abort",
        () => {
          cancelled.resolve(undefined);
        },
        { once: true },
      );
      started.resolve(undefined);
      await cancelled.promise;
      return { code: 137 };
    },
  });
  try {
    const fetching = f.unit.fetch({ ...request, signal: abort.signal }, f.lease);
    await started.promise;
    abort.abort("lease_invalid");
    expect(await fetching).toMatchObject({ ok: false, reason: "aborted" });
    expect(f.lifecycle.slice(-2)).toEqual(["end", "rm"]);
    expect(await readdir(f.controlRoot)).toEqual([]);
  } finally {
    await f.clean();
  }
});

// Kills: a create-after-release orphan.
test("closing during create prevents start and still removes the unit", async () => {
  const creating = Promise.withResolvers<undefined>();
  const created = Promise.withResolvers<undefined>();
  const f = await fake({
    onCreate: () => {
      creating.resolve(undefined);
      return created.promise;
    },
  });
  try {
    const fetching = f.unit.fetch(request, f.lease);
    await creating.promise;
    f.scenarios.open = false;
    created.resolve(undefined);
    expect(await fetching).toEqual({
      ok: false,
      reason: "aborted",
      detail: "Dependency fetch stopped because the lease closed",
    });
    expect(f.lifecycle).toEqual(["begin", "rm", "create", "end", "rm"]);
    expect(await readdir(f.controlRoot)).toEqual([]);
  } finally {
    await f.clean();
  }
});

// Kills: sweeping lease containers whose id starts with fetch-, or never recovering from a failed sweep.
test("startup sweep is narrowly scoped, memoized, and retried after failure", async () => {
  const f = await fake({
    names: "cell.fetch-old\ncell-fetch-live\ncell-live\ncell.fetch-bad.name\n",
  });
  try {
    const stale = join(f.controlRoot, "1".repeat(16));
    const foreign = join(f.controlRoot, "not-ours");
    await mkdir(join(stale, storeMarker), { recursive: true });
    const otherStore = join(f.controlRoot, "2".repeat(16));
    const foreignMarker = createHash("sha256").update("/another/podman/root").digest("hex");
    await mkdir(join(otherStore, `store-${foreignMarker}`), { recursive: true });
    await mkdir(join(f.controlRoot, "3".repeat(16)));
    await writeFile(foreign, "foreign");
    f.scenarios.psFails = true;
    expect(await rejectionReason(f.unit.ready(f.lease))).toContain(
      "Dependency fetch sweep unavailable",
    );
    expect(f.scenarios.stagingSweeps).toBe(0);
    f.scenarios.psFails = false;
    await Promise.all([f.unit.ready(f.lease), f.unit.ready(f.lease)]);
    await f.unit.ready(f.lease);
    expect(f.calls.map(({ argv }) => argv)).toEqual([
      ["ps", "--all", "--format", "{{.Names}}"],
      ["ps", "--all", "--format", "{{.Names}}"],
      ["rm", "--force", "--volumes", "--time", "0", "cell.fetch-old"],
      ["container", "exists", "cell.fetch-old"],
    ]);
    // The orphan's tmpfs volumes go with it.
    expect(f.volumes).toEqual([["volume", "remove", "cell.fetch-old-tmp", "cell.fetch-old-home"]]);
    expect(f.scenarios.stagingSweeps).toBe(1);
    expect((await readdir(f.controlRoot)).sort()).toEqual([
      "2".repeat(16),
      "3".repeat(16),
      "not-ours",
    ]);
    expect(await readFile(foreign, "utf8")).toBe("foreign");
  } finally {
    await f.clean();
  }
});

// Kills: sweeping directories before orphan removal is proven, trusting truncated Podman output,
// or following a control entry that merely has a fetch-shaped name.
test.each([
  "no such container",
  'Error: no container with name or ID "cell.fetch-stale" found: no such container\n',
])("startup sweep requires trustworthy removal before cleanup (%j)", async (missing) => {
  let existsCode = 0;
  const f = await fake({
    names: "cell.fetch-stale\n",
    onRemove: () => ({ code: 125, stderr: encoder.encode(missing) }),
    onExists: () => ({ code: existsCode }),
  });
  try {
    const stale = join(f.controlRoot, "a".repeat(16));
    const foreign = join(f.controlRoot, "foreign");
    const link = join(f.controlRoot, "b".repeat(16));
    const file = join(f.controlRoot, "c".repeat(16));
    await mkdir(join(stale, storeMarker), { recursive: true });
    await mkdir(foreign);
    await symlink(foreign, link);
    await writeFile(file, "keep");
    f.scenarios.psTruncated = true;
    expect(await rejectionReason(f.unit.ready(f.lease))).toContain(
      "Dependency fetch sweep unavailable",
    );
    f.scenarios.psTruncated = false;
    f.scenarios.psDrainBounded = true;
    expect(await rejectionReason(f.unit.ready(f.lease))).toContain(
      "Dependency fetch sweep unavailable",
    );
    expect(f.calls.map(({ argv }) => argv[0])).toEqual(["ps", "ps"]);
    f.scenarios.psDrainBounded = false;
    expect(await rejectionReason(f.unit.ready(f.lease))).toContain("removal could not be proven");
    expect(f.calls.at(-1)?.argv).toEqual(["container", "exists", "cell.fetch-stale"]);
    expect(f.scenarios.stagingSweeps).toBe(0);
    expect((await lstat(stale)).isDirectory()).toBe(true);

    existsCode = 1;
    await f.unit.ready(f.lease);
    expect(f.calls.at(-1)?.argv[0]).toBe("container");
    expect(f.scenarios.stagingSweeps).toBe(1);
    expect((await readdir(f.controlRoot)).sort()).toEqual([
      "b".repeat(16),
      "c".repeat(16),
      "foreign",
    ]);
    expect((await lstat(link)).isSymbolicLink()).toBe(true);
    expect(await readFile(file, "utf8")).toBe("keep");
  } finally {
    await f.clean();
  }
});

// Kills: inferring absence from rm success, trusting a synthetic rm timeout or partial stderr,
// accepting an inconclusive exists result as absence, or treating exit 1 with stderr as absence.
test.each([
  { label: "rm success, still present", rm: {}, exists: { code: 0 }, absent: false },
  { label: "rm error, now absent", rm: { code: 125 }, exists: { code: 1 }, absent: true },
  {
    label: "rm timeout, now absent",
    rm: { code: 124, timedOut: true },
    exists: { code: 1 },
    absent: false,
  },
  { label: "exists error", rm: {}, exists: { code: 125 }, absent: false },
  { label: "exists timeout", rm: {}, exists: { code: 1, timedOut: true }, absent: false },
  {
    label: "exists truncation",
    rm: {},
    exists: { code: 1, outputLimitReached: true },
    absent: false,
  },
  {
    label: "exists output cut off by drain bound",
    rm: {},
    exists: { code: 1, streamsClosedByBound: true },
    absent: false,
  },
  {
    label: "exists exit 1 with stdout",
    rm: {},
    exists: { code: 1, stdout: encoder.encode("unexpected") },
    absent: false,
  },
  {
    label: "exists exit 1 with stderr",
    rm: { code: 125 },
    exists: { code: 1, stderr: encoder.encode("Error: storage unavailable\n") },
    absent: false,
  },
  {
    label: "multiline rm error",
    rm: { code: 1, stderr: encoder.encode("no such container\nother error\n") },
    exists: { code: 0 },
    absent: false,
  },
])("startup sweep checks absence: $label", async ({ rm: removal, exists, absent }) => {
  const f = await fake({
    names: "cell.fetch-stale\n",
    onRemove: () => removal,
    onExists: () => exists,
  });
  try {
    if (absent) await f.unit.ready(f.lease);
    else
      expect(await rejectionReason(f.unit.ready(f.lease))).toContain("removal could not be proven");
    expect(f.calls.at(-1)?.argv).toEqual(
      removal.timedOut !== true
        ? ["container", "exists", "cell.fetch-stale"]
        : ["rm", "--force", "--volumes", "--time", "0", "cell.fetch-stale"],
    );
    expect(f.scenarios.stagingSweeps).toBe(absent ? 1 : 0);
    expect(f.volumes).toHaveLength(absent ? 1 : 0);
  } finally {
    await f.clean();
  }
});

// Kills: treating a synthetic timeout as process exit and proving absence before a late create.
test("a create that survives termination retains its binds until exit and removal", async () => {
  const directory = await mkdtemp("/tmp/cfu-create-");
  const binary = join(directory, "create");
  const release = join(directory, "release");
  const committed = join(directory, "committed");
  const signalled = join(directory, "signalled");
  const staging = join(directory, "staging");
  const child: { exit?: Promise<number> } = {};
  let probes = 0;
  const f = await fake({
    onExists: async (): Promise<Partial<CommandResult>> => {
      probes += 1;
      if (probes === 1) return { code: 1 };
      // The successful proof must happen after the child performed its last mutation.
      return { code: (await Bun.file(committed).exists()) ? 1 : 0 };
    },
    runCreate: (command): Promise<CommandResult> =>
      runPodmanProcess({
        ...command,
        argv: [binary, release, committed, signalled],
        timeoutMs: 500,
        trackExit: (exit): void => {
          child.exit = exit;
          command.trackExit?.(exit, 1);
        },
      }),
    removeStage: (path): Promise<void> => rm(path, { recursive: true }),
  });
  try {
    await mkdir(staging);
    await writeFile(
      binary,
      `#!/bin/sh
trap ': > "$3"' TERM
while [ ! -e "$1" ]; do /bin/sleep 0.02; done
: > "$2"
`,
    );
    await chmod(binary, 0o700);
    const rejected = await rejectionReason(f.unit.fetch({ ...request, staging }, f.realLease));
    expect(rejected).toContain("slot must be retired");
    expect(await Bun.file(signalled).exists()).toBe(true);
    expect(f.lifecycle).toEqual(["rm", "container", "create"]);
    expect(f.realLease.fetchOpen(leaseId)).toBe(false);
    expect(await readdir(f.controlRoot)).toHaveLength(1);
    expect((await lstat(staging)).isDirectory()).toBe(true);
    await writeFile(release, "");
    expect(await f.realLease.removeOrphanFetchUnit(name)).toBe("removed");
    expect(await Bun.file(committed).exists()).toBe(true);
    expect(f.lifecycle.slice(-2)).toEqual(["rm", "container"]);
    expect(await readdir(f.controlRoot)).toEqual([]);
    expect(await readdir(directory)).not.toContain("staging");
  } finally {
    await writeFile(release, "");
    if (child.exit !== undefined) await child.exit;
    await f.clean();
    await rm(directory, { recursive: true, force: true });
  }
});

// Kills: waiting for proxy close before removing, or reclaiming binds without absence proof.
test("stuck proxy close does not prevent a real removal attempt or release its binds", async () => {
  const entered = Promise.withResolvers<true>();
  const exists = Promise.withResolvers<Partial<CommandResult>>();
  const stageRemoved = Promise.withResolvers<true>();
  let probes = 0;
  const staging = await mkdtemp("/tmp/cfu-stage-");
  const tree = join(staging, "tree");
  const cache = join(staging, "cache");
  await mkdir(tree);
  await mkdir(cache);
  const f = await fake({
    onExists: (): Partial<CommandResult> | Promise<Partial<CommandResult>> => {
      probes += 1;
      if (probes !== 2) return { code: 1 };
      entered.resolve(true);
      return exists.promise;
    },
    removeStage: async (path): Promise<void> => {
      await rm(path, { recursive: true, force: true });
      stageRemoved.resolve(true);
    },
  });
  const listener: { finishClose?: () => void } = {};
  const close = spyOn(Server.prototype, "close").mockImplementationOnce(function (
    this: Server,
    callback?: (error?: Error) => void,
  ): Server {
    listener.finishClose = (): void => {
      delete listener.finishClose;
      Server.prototype.close.call(this, callback);
    };
    return this;
  });
  const result = rejectionReason(f.unit.fetch({ ...request, staging }, f.realLease));
  try {
    expect(
      await Promise.race([entered.promise.then(() => true), Bun.sleep(1_500).then(() => false)]),
    ).toBe(true);
    expect(listener.finishClose).toBeDefined();
    expect(f.lifecycle.slice(-2)).toEqual(["rm", "container"]);
    const [control] = await readdir(f.controlRoot);
    if (control === undefined) throw new Error("control bind missing");
    const driver = join(f.controlRoot, control, "driver.js");
    expect(await Bun.file(driver).exists()).toBe(true);
    expect((await lstat(tree)).isDirectory()).toBe(true);
    expect((await lstat(cache)).isDirectory()).toBe(true);
    exists.resolve({ code: 125 });
    expect(await result).toContain("slot must be retired");
    expect(await Bun.file(driver).exists()).toBe(true);
    expect((await lstat(tree)).isDirectory()).toBe(true);
    expect((await lstat(cache)).isDirectory()).toBe(true);
    const retry = f.realLease.removeOrphanFetchUnit(name);
    try {
      expect(
        await Promise.race([
          stageRemoved.promise.then(() => true),
          Bun.sleep(750).then(() => false),
        ]),
      ).toBe(true);
      expect(await Bun.file(driver).exists()).toBe(true);
    } finally {
      listener.finishClose?.();
      expect(await retry).toBe("removed");
    }
    expect(await readdir(f.controlRoot)).toEqual([]);
  } finally {
    exists.resolve({ code: 125 });
    close.mockRestore();
    listener.finishClose?.();
    await result;
    await f.clean();
    await rm(staging, { recursive: true, force: true });
  }
});

// Kills: deleting control files after a rejected close, memoizing the rejection, or masking
// a pending retirement sentinel with the stop error.
test.each([
  { label: "no retirement", state: {}, expected: "Error: fixture stop failure" },
  {
    label: "pending retirement",
    state: { ExitCode: 87 },
    expected: "Error: slot must be retired: dependency fetch scratch mounts could not be proven",
  },
])("a proxy stop failure still proves removal ($label)", async ({ state, expected }) => {
  const f = await fake({ state });
  const listening: Server[] = [];
  const close = spyOn(Server.prototype, "close").mockImplementationOnce(function (
    this: Server,
    callback?: (error?: Error) => void,
  ): Server {
    listening.push(this);
    callback?.(new Error("fixture stop failure"));
    return this;
  });
  try {
    await f.unit.ready(f.realLease);
    expect(await rejectionReason(f.unit.fetch(request, f.realLease))).toBe(expected);
    expect(f.lifecycle.slice(-2)).toEqual(["rm", "container"]);
    expect(await readdir(f.controlRoot)).toHaveLength(1);
    const [server] = listening;
    if (server === undefined) throw new Error("fixture close did not run");
    const closed = once(server, "close").then(() => true);
    await f.unit.ready(f.realLease);
    expect(await Promise.race([closed, Bun.sleep(1_000).then(() => false)])).toBe(true);
    const deadline = Date.now() + 1_000;
    while ((await readdir(f.controlRoot)).length > 0 && Date.now() < deadline) await Bun.sleep(10);
    expect(await readdir(f.controlRoot)).toEqual([]);
  } finally {
    close.mockRestore();
    for (const server of listening) server.close();
    await f.clean();
  }
});
