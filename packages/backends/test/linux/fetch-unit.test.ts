import type { Stats } from "node:fs";

import { expect, spyOn, test } from "bun:test";
import { once } from "node:events";
import { lstat, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { connect, Server } from "node:net";
import { join } from "node:path";
import { getuid } from "node:process";

import {
  type CommandRequest,
  type CommandResult,
  fetchBunfig,
  fetchDriverSource,
  type FetchLease,
  FetchUnit,
  podmanFetchArgv,
  removeDependencyFetchContainer,
} from "#linux-backend";

import { encoder, inputs, registry, signal, tuple } from "./dependency-fixtures.js";
import { image, limits, rejectionReason } from "./harness.js";

const leaseId = "fixture";
const name = "cell.fetch-fixture";
const request = { leaseId, image, limits, tuple, inputs, signal, staging: "/state/stage" };
const state = {
  Status: "exited",
  ExitCode: 0,
  OOMKilled: false,
  Error: "",
  StartedAt: "2026-01-01T00:00:00Z",
};

interface Script {
  readonly names?: string;
  readonly state?: Partial<typeof state>;
  readonly createCode?: number;
  readonly inspectCode?: number;
  readonly onRemove?: () => Partial<CommandResult>;
  readonly onStart?: (request: CommandRequest) => Promise<Partial<CommandResult>>;
  readonly onCreate?: (control: string) => Promise<void>;
  readonly onExists?: () => Partial<CommandResult>;
}

function result(patch: Partial<CommandResult> = {}): CommandResult {
  return {
    code: 0,
    stdout: encoder.encode(""),
    stderr: encoder.encode(""),
    timedOut: false,
    outputLimitReached: false,
    streamsClosedByBound: false,
    cpuS: 0,
    peakRssKiB: 0,
    ...patch,
  };
}

interface FakeFetch {
  readonly calls: CommandRequest[];
  readonly controlRoot: string;
  readonly lease: FetchLease;
  readonly lifecycle: string[];
  readonly retired: string[];
  readonly scenarios: {
    open: boolean;
    psFails: boolean;
    psTruncated: boolean;
    stagingSweeps: number;
  };
  readonly unit: FetchUnit;
  /** The `podman volume` commands, kept apart from the unit lifecycle verbs. */
  readonly volumes: (readonly string[])[];
  clean(): Promise<void>;
}

async function fake(script: Script = {}): Promise<FakeFetch> {
  const controlRoot = await mkdtemp("/tmp/cfu-");
  const uid = getuid?.();
  if (uid === undefined) throw new Error("missing uid");
  const scenarios = { open: true, psFails: false, psTruncated: false, stagingSweeps: 0 };
  const calls: CommandRequest[] = [];
  const lifecycle: string[] = [];
  const volumes: (readonly string[])[] = [];
  const retired: string[] = [];
  const run = async (command: CommandRequest): Promise<CommandResult> => {
    if (command.argv[0] === "volume") {
      volumes.push(command.argv);
      return result();
    }
    calls.push(command);
    const verb = command.argv[0];
    if (verb !== undefined) lifecycle.push(verb);
    switch (verb ?? "") {
      case "ps":
        return result({
          code: scenarios.psFails ? 125 : 0,
          outputLimitReached: scenarios.psTruncated,
          stdout: encoder.encode(script.names ?? ""),
        });
      case "rm":
        return result(script.onRemove?.());
      case "container":
        return result({ code: 1, ...script.onExists?.() });
      case "create": {
        const [control] = await readdir(controlRoot);
        if (control === undefined) throw new Error("control directory missing");
        await script.onCreate?.(join(controlRoot, control));
        return result({ code: script.createCode ?? 0 });
      }
      case "start":
        return result(await script.onStart?.(command));
      case "inspect":
        return result({
          code: script.inspectCode ?? 0,
          stdout: encoder.encode(JSON.stringify({ ...state, ...script.state })),
        });
      default:
        throw new Error("unexpected command");
    }
  };
  const removeFetchUnit = async (): Promise<void> => {
    await run({ argv: ["rm", "--force", "--volumes", "--time", "0", name], env: {} });
  };
  const commands = {
    base: (argv: readonly string[], extras?: Partial<CommandRequest>): CommandRequest => ({
      argv,
      env: {},
      ...extras,
    }),
    run,
  };
  const lease: FetchLease = {
    beginFetch(id): string {
      expect(id).toBe(leaseId);
      lifecycle.push("begin");
      return name;
    },
    fetchOpen: (): boolean => scenarios.open,
    removeFetchUnit,
    removeOrphanFetchUnit: (unit): Promise<boolean> =>
      removeDependencyFetchContainer(commands, unit),
    createFetchUnit: (_id, create): Promise<CommandResult> => create(),
    async endFetch(): Promise<void> {
      lifecycle.push("end");
      await removeFetchUnit();
    },
    retireDependencyLease(id): void {
      retired.push(id);
    },
  };
  const unit = new FetchUnit({
    commands,
    registry,
    origins: ["https://registry.example"],
    controlRoot,
    cgroupParent: "fixture.slice",
    serviceUid: uid,
    timeoutMs: 12345,
    removeStage: (): Promise<void> => Promise.reject(new Error("unexpected staging removal")),
    sweepStaging: (): Promise<void> => {
      scenarios.stagingSweeps += 1;
      return Promise.resolve();
    },
  });
  return {
    calls,
    controlRoot,
    lease,
    lifecycle,
    retired,
    scenarios,
    unit,
    volumes,
    clean: (): Promise<void> => rm(controlRoot, { recursive: true, force: true }),
  };
}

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
    await mkdir(stale);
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
    expect(await readdir(f.controlRoot)).toEqual(["not-ours"]);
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
  let removal: Partial<CommandResult> = { code: 1, stderr: encoder.encode("permission denied") };
  const f = await fake({
    names: "cell.fetch-stale\n",
    onRemove: () => removal,
    onExists: () => ({ code: 125 }),
  });
  try {
    const stale = join(f.controlRoot, "a".repeat(16));
    const foreign = join(f.controlRoot, "foreign");
    const link = join(f.controlRoot, "b".repeat(16));
    const file = join(f.controlRoot, "c".repeat(16));
    await mkdir(stale);
    await mkdir(foreign);
    await symlink(foreign, link);
    await writeFile(file, "keep");
    f.scenarios.psTruncated = true;
    expect(await rejectionReason(f.unit.ready(f.lease))).toContain(
      "Dependency fetch sweep unavailable",
    );
    expect(f.calls.map(({ argv }) => argv[0])).toEqual(["ps"]);
    f.scenarios.psTruncated = false;
    expect(await rejectionReason(f.unit.ready(f.lease))).toContain("removal could not be proven");
    removal = { timedOut: true };
    expect(await rejectionReason(f.unit.ready(f.lease))).toContain("removal could not be proven");
    removal = { code: 1, stderr: encoder.encode("no such container"), outputLimitReached: true };
    expect(await rejectionReason(f.unit.ready(f.lease))).toContain("removal could not be proven");
    expect(f.scenarios.stagingSweeps).toBe(0);
    expect((await lstat(stale)).isDirectory()).toBe(true);

    removal = { code: 1, stderr: encoder.encode(missing) };
    await f.unit.ready(f.lease);
    expect(f.calls.at(-1)?.argv[0]).toBe("rm");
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

// Kills: inferring absence from rm success, trusting a partial stderr match, accepting an
// inconclusive exists result as absence, or treating exit 1 with stderr as absence.
test.each([
  { label: "rm success, still present", rm: {}, exists: { code: 0 }, absent: false },
  { label: "rm error, now absent", rm: { code: 125 }, exists: { code: 1 }, absent: true },
  { label: "exists error", rm: {}, exists: { code: 125 }, absent: false },
  { label: "exists timeout", rm: {}, exists: { code: 1, timedOut: true }, absent: false },
  {
    label: "exists truncation",
    rm: {},
    exists: { code: 1, outputLimitReached: true },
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
    expect(f.calls.at(-1)?.argv).toEqual(["container", "exists", "cell.fetch-stale"]);
    expect(f.scenarios.stagingSweeps).toBe(absent ? 1 : 0);
    expect(f.volumes).toHaveLength(absent ? 1 : 0);
  } finally {
    await f.clean();
  }
});

// Kills: letting a proxy stop failure skip the removal proof or control cleanup, or masking a
// pending retirement sentinel with the stop error.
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
  ) {
    listening.push(this);
    callback?.(new Error("fixture stop failure"));
    return this;
  });
  try {
    expect(await rejectionReason(f.unit.fetch(request, f.lease))).toBe(expected);
    expect(f.lifecycle.slice(-2)).toEqual(["end", "rm"]);
    expect(await readdir(f.controlRoot)).toEqual([]);
  } finally {
    close.mockRestore();
    for (const server of listening) server.close();
    await f.clean();
  }
});
