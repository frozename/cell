import type { Stats } from "node:fs";
import type { Socket } from "node:net";

import { expect, test } from "bun:test";
import { once } from "node:events";
import { lstat, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { connect } from "node:net";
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
  readonly onStart?: (request: CommandRequest) => Promise<Partial<CommandResult>>;
  readonly onCreate?: (control: string) => Promise<void>;
  readonly endError?: Error;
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
  readonly scenarios: { open: boolean; psFails: boolean; stagingSweeps: number };
  readonly unit: FetchUnit;
  clean(): Promise<void>;
}

async function fake(script: Script = {}): Promise<FakeFetch> {
  const controlRoot = await mkdtemp("/tmp/cfu-");
  const uid = getuid?.();
  if (uid === undefined) throw new Error("missing uid");
  const scenarios = { open: true, psFails: false, stagingSweeps: 0 };
  const calls: CommandRequest[] = [];
  const lifecycle: string[] = [];
  const run = async (command: CommandRequest): Promise<CommandResult> => {
    calls.push(command);
    const verb = command.argv[0];
    if (verb !== undefined) lifecycle.push(verb);
    switch (verb ?? "") {
      case "ps":
        return result({
          code: scenarios.psFails ? 125 : 0,
          stdout: encoder.encode(script.names ?? ""),
        });
      case "rm":
        return result();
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
  const lease: FetchLease = {
    beginFetch(id) {
      expect(id).toBe(leaseId);
      lifecycle.push("begin");
      return name;
    },
    fetchOpen: () => scenarios.open,
    removeFetchUnit,
    async endFetch() {
      lifecycle.push("end");
      await removeFetchUnit();
      if (script.endError !== undefined) throw script.endError;
    },
  };
  const unit = new FetchUnit({
    commands: { base: (argv, extras): CommandRequest => ({ argv, env: {}, ...extras }), run },
    registry,
    origins: ["https://registry.example"],
    controlRoot,
    cgroupParent: "fixture.slice",
    serviceUid: uid,
    timeoutMs: 12345,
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
    scenarios,
    unit,
    clean: (): Promise<void> => rm(controlRoot, { recursive: true, force: true }),
  };
}

const mode = ({ mode: bits }: Stats): number => bits & 0o7777;

// Kills: running without the proxy, wrong control-file modes, or leaking the control dir.
test("fetch creates one isolated unit with live per-fill proxy files", async () => {
  const f = await fake({
    async onCreate(control) {
      expect(mode(await lstat(control))).toBe(0o711);
      expect((await readdir(control)).sort()).toEqual(["bunfig.toml", "driver.js", "proxy.sock"]);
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
    await f.unit.ready();
    expect(await f.unit.fetch(request, f.lease)).toEqual({ ok: true });
    expect(f.lifecycle).toEqual(["ps", "begin", "rm", "create", "start", "inspect", "end", "rm"]);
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

// Kills: swallowing an unprovable fetch-unit removal.
test("unproven removal propagates after shutting down the live proxy", async () => {
  const connected = Promise.withResolvers<Socket>();
  const f = await fake({
    endError: new Error("slot must be retired: fixture"),
    async onCreate(control) {
      const client = connect(join(control, "proxy.sock"));
      await once(client, "connect");
      client.resume();
      connected.resolve(client);
    },
  });
  try {
    const fetching = f.unit.fetch(request, f.lease);
    const client = await connected.promise;
    const closed = once(client, "close");
    expect(await rejectionReason(fetching)).toContain("slot must be retired: fixture");
    await closed;
    expect(client.destroyed).toBe(true);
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
    expect(await rejectionReason(f.unit.ready())).toContain("Dependency fetch sweep unavailable");
    expect(f.scenarios.stagingSweeps).toBe(0);
    f.scenarios.psFails = false;
    await Promise.all([f.unit.ready(), f.unit.ready()]);
    await f.unit.ready();
    expect(f.calls.map(({ argv }) => argv)).toEqual([
      ["ps", "--all", "--format", "{{.Names}}"],
      ["ps", "--all", "--format", "{{.Names}}"],
      ["rm", "--force", "--volumes", "--time", "0", "cell.fetch-old"],
    ]);
    expect(f.scenarios.stagingSweeps).toBe(1);
    expect(await readdir(f.controlRoot)).toEqual(["not-ours"]);
    expect(await readFile(foreign, "utf8")).toBe("foreign");
  } finally {
    await f.clean();
  }
});
