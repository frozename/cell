import type { AcquireResponse } from "@cell/contract";
import type { ControlError, ControlRequest, ControlResult } from "@cell/node";

import { formatDeferMarker, formatTimeoutMarker, parseMarkers } from "@cell/contract";
import { validateDependencyInputs, WorkPacer } from "@cell/executor";
import { createNodeService } from "@cell/node";
import { interpretExit } from "@cell/sdk";
import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { appendFile, readFile, rm } from "node:fs/promises";
import { join } from "node:path";

import { portableTestFiles } from "../scripts/test-files.js";
import { fakeBackend } from "./e2e/fake-backend.js";
import {
  openFixtureRegistry,
  tempDirectory,
  writeClientState,
  writeFixtureRepo,
  writeManyFiles,
} from "./e2e/fixture.js";
import {
  childSeconds,
  cli,
  clientId,
  controlAdapter,
  overheadReport,
  percentile,
  podmanSpawnLog,
  podmanSubcommand,
  recorder,
  recordRun,
  type RunSample,
  settleSpawns,
  type SpawnSource,
  twoLeaseScenario,
} from "./e2e/harness.js";
import { createIssuer, directControl, directRequest, gc, nodeDependencies } from "./e2e/node.js";
import { ROOT } from "./repo.js";

// Kills: allowing either portable test runner to discover the real Podman suite.
test("portable test runners exclude the root linux-real suite", async () => {
  const files = await portableTestFiles(ROOT);
  expect({
    backendReal: files.some((file) => file.startsWith("packages/backends/test/linux-real/")),
    rootReal: files.some((file) => file.startsWith("test/linux-real/")),
  }).toEqual({ backendReal: false, rootReal: false });
  const config = Bun.TOML.parse(await Bun.file(join(ROOT, "bunfig.toml")).text());
  expect(config).toMatchObject({
    test: { pathIgnorePatterns: ["packages/backends/test/linux-real/**", "test/linux-real/**"] },
  });
});

// Kills: reading the child rc or CPU time as wall time, accepting a nonterminal or short trailer, or skipping rc, secs, cpuS, or RSS validation.
test("child wall time comes from the terminal exec trailer", () => {
  expect(childSeconds("child stderr\n@@SANDBOX-RC 1 0.321 0.2 4096@@\n")).toBe(0.321);
  const marker = formatTimeoutMarker(["sleep", "30"], 2);
  expect(childSeconds(marker + "\n@@SANDBOX-RC 124 2 0 0@@\n")).toBe(2);
  expect(childSeconds("@@SANDBOX-RC 0 3 0 0@@\nnot terminal\n")).toBeUndefined();
  expect(childSeconds("@@SANDBOX-RC junk@@\n")).toBeUndefined();
  expect(childSeconds("@@SANDBOX-RC bad 0.321 0.2 4096@@\n")).toBeUndefined();
  expect(childSeconds("@@SANDBOX-RC 1 3e-1 0.2 4096@@\n")).toBeUndefined();
  expect(childSeconds("@@SANDBOX-RC 1 0.321 2e-1 4096@@\n")).toBeUndefined();
  expect(childSeconds("@@SANDBOX-RC 1 0.321 0.2 bad@@\n")).toBeUndefined();
});

// Kills: interpolated, off-by-one, or unsorted percentiles.
test("percentiles use nearest rank without mutating the samples", () => {
  const values = [10, 3, 1, 9, 5, 2, 8, 6, 4, 7];
  expect(percentile([4], 0.5)).toBe(4);
  expect(percentile([4], 0.9)).toBe(4);
  expect(percentile(values, 0.5)).toBe(5);
  expect(percentile(values, 0.9)).toBe(9);
  expect(values[0]).toBe(10);
});

function sample(totalS: number): RunSample {
  return {
    rc: 0,
    stdout: "",
    stderr: "",
    totalS,
    exchanges: [],
    verbs: {
      acquire: 0.1,
      connect: 0.01,
      hello: 0.02,
      syncPlan: 0.03,
      syncApply: 0.04,
      prepare: 0.14,
      exec: 0.23456,
      release: 0.2,
    },
    childS: 0.1,
    syncApplyBytes: 1024,
    cacheHit: true,
  };
}

// Kills: ignoring the lifecycle count of an opted-in lazy backend, or hard-coding the default.
test("overhead report subtracts the lifecycle count the backend pays", () => {
  const baseline = { cycleS: 0.2, execS: 0.1 };
  const host = { parallelism: 4, podman: "podman version fixture" };
  const runs = Array.from({ length: 12 }, () => sample(0.875));
  const lazy = overheadReport(runs, baseline, host, 1);
  expect(lazy.baseline.lifecyclesPerRun).toBe(1);
  expect(lazy.cellOverheadP50S).toBe(0.575);
  expect(overheadReport(runs, baseline, host).cellOverheadP50S).toBe(0.375);
});

// Kills: retaining either warm-up, subtracting only one lifecycle, using the CI threshold as either production gate, or gating p90 on the p50 sample.
test("overhead report uses ten steady-state samples and two Podman lifecycles", () => {
  const baseline = { cycleS: 0.2, execS: 0.1 };
  const host = { parallelism: 4, podman: "podman version fixture" };
  const warm = Array.from({ length: 10 }, () => sample(0.875));
  const prefix = [sample(10), sample(12)];
  const report = overheadReport([...prefix, ...warm], baseline, host);
  expect(report).toMatchObject({
    schema: "cell-e2e-overhead/v2",
    samples: 10,
    discarded: 2,
    totalS: { p50S: 0.875, p90S: 0.875, maxS: 0.875 },
    childS: { p50S: 0.1 },
    execOverheadS: { p50S: 0.135 },
    verbs: { exec: { p50S: 0.235 } },
    baseline: { ...baseline, lifecyclesPerRun: 2 },
    syncApplyBytes: 1024,
    cellOverheadP50S: 0.375,
    cellOverheadP90S: 0.375,
    gates: {
      ciTotalP50MaxS: 5,
      ciCellOverheadP50MaxS: 1.5,
      ciTotalP90MaxS: 10,
      productionP50MaxS: 1,
      productionP90MaxS: 1.5,
      productionGateMet: true,
      productionP90GateMet: true,
    },
    host,
  });
  expect(report.podmanSpawns).toBeUndefined();
  for (const total of [1, 1.1]) {
    const runs = Array.from({ length: 10 }, () => sample(total));
    expect(overheadReport([...prefix, ...runs], baseline, host).gates.productionGateMet).toBe(
      false,
    );
  }
  const tail = [...Array.from({ length: 8 }, () => sample(0.9)), sample(2), sample(2)];
  const tailGates = overheadReport([...prefix, ...tail], baseline, host).gates;
  expect(tailGates.productionGateMet).toBe(true);
  expect(tailGates.productionP90GateMet).toBe(false);
});

const controlErrors = [
  ["INTERNAL_SERVER_ERROR", "transport"],
  ["UNAUTHORIZED", "client_error"],
  ["FORBIDDEN", "client_error"],
  ["BAD_REQUEST", "client_error"],
] as const satisfies readonly [ControlError["code"], string][];

// Kills: reporting every control error as transport or client_error, or dropping bearer or input.
test.each(controlErrors)("control adapter maps %s to %s", async (code, reason) => {
  const requests: ControlRequest[] = [];
  const fail = (request: ControlRequest): Promise<ControlResult<never>> => {
    requests.push(request);
    return Promise.resolve({ ok: false, error: { code, message: "fixture error" } });
  };
  const bearer = "e2e-bearer-fixture";
  const record = recorder();
  const control = controlAdapter({ acquire: fail, renew: fail, release: fail }, bearer, record);
  const renew = { leaseId: "e2e-lease", ttlS: 900 };
  const release = { leaseId: "e2e-lease" };
  const replies = await Promise.allSettled([
    control.acquire(directRequest),
    control.renew(renew),
    control.release(release),
  ]);
  for (const reply of replies) {
    expect(reply).toMatchObject({ status: "rejected", reason: { name: "DeferError", reason } });
  }
  expect(requests).toEqual([directRequest, renew, release].map((input) => ({ bearer, input })));
  expect(record.granted.size).toBe(0);
});

// Kills: returning a live refusal object across the control seam.
test("control adapter clones the node response without counting a refusal as a grant", async () => {
  const data: AcquireResponse = { ok: false, reason: "ConcurrencyCap", detail: "fixture refusal" };
  const acquire = (): Promise<ControlResult<AcquireResponse>> =>
    Promise.resolve({ ok: true, data });
  const record = recorder();
  const control = controlAdapter(
    {
      acquire,
      renew: () => Promise.reject(new Error("Unexpected renew")),
      release: () => Promise.reject(new Error("Unexpected release")),
    },
    "e2e-bearer-fixture",
    record,
  );
  const reply = await control.acquire(directRequest);
  expect(reply).toEqual(data);
  expect(reply).not.toBe(data);
  expect(record.granted.size).toBe(0);
});

// Kills: moving timeout past the command delimiter or relying on client defaults for required flags.
test("CLI arguments match the sandbox grammar with and without timeout", () => {
  const command = ["/bin/sh", "-c", "exit 2"] as const;
  const prefix = [
    "run",
    "--worktree",
    "/workspace",
    "--cwd",
    ".",
    "--class",
    "lint",
    "--local",
    "defer",
    "--shadow",
    "never",
  ];
  expect(cli("/workspace", "lint", command)).toEqual([...prefix, "--tag", "e2e", "--", ...command]);
  expect(cli("/workspace", "lint", command, 2)).toEqual([
    ...prefix,
    "--timeout",
    "2",
    "--tag",
    "e2e",
    "--",
    ...command,
  ]);
});

// Kills: fixture lock resolution outside the configured registry or without the transitive beta-to-alpha graph.
test("fixture lockfile resolves a policy-valid transitive graph from the fixture registry", async () => {
  const worktree = await tempDirectory("lockfile-test");
  try {
    const registry = await openFixtureRegistry();
    try {
      await writeFixtureRepo(worktree, registry, { lockfile: true });
      const bytes = await readFile(join(worktree, "bun.lock"));
      const rootManifest = await readFile(join(worktree, "package.json"));
      const digest = createHash("sha256").update(bytes).digest("hex");
      const result = await validateDependencyInputs(
        { lockfile: { name: "bun.lock", bytes }, rootManifest, members: [], patches: [] },
        digest,
        [registry.origin],
        new WorkPacer(() => undefined),
      );
      expect(result).toBeDefined();
      expect(bytes.toString()).toContain('"alpha": "1.0.0"');
      expect(registry.count("/alpha")).toBeGreaterThan(0);
      expect(registry.count("/beta")).toBeGreaterThan(0);
    } finally {
      await registry.close();
    }
  } finally {
    await rm(worktree, { recursive: true, force: true });
  }
}, 30_000);

// Kills: bypassing SDK or node framing, preparing without a lockfile, dropping execution or release, refusing without waiting, or leaving a workspace after GC.
test("SDK and node round-trip pass, fail, lint, timeout, pool refusal and GC", async () => {
  const worktree = await tempDirectory("smoke-worktree");
  const stateDir = await tempDirectory("smoke-state");
  try {
    await writeFixtureRepo(worktree, undefined, { lockfile: false });
    await writeClientState(stateDir, worktree, clientId);
    const { backend, workspaces } = fakeBackend();
    const issuer = createIssuer();
    const bearer = issuer.issue(clientId);
    const service = await createNodeService(
      nodeDependencies(
        { backend, databasePath: join(stateDir, "node.db"), prepare: "none" },
        issuer,
      ),
    );
    try {
      const granted = new Set<string>();
      const config = { service, stateDir, bearer };
      const pass = await recordRun(cli(worktree, "test", ["/bin/true"]), config, granted);
      expect(pass).toMatchObject({
        rc: 0,
        stdout: "",
        stderr: "",
        exchanges: ["hello", "sync-plan", "sync-apply", "exec"],
      });
      expect(pass.cacheHit).toBeUndefined();
      expect(Object.keys(pass.verbs)).toEqual([
        "acquire",
        "connect",
        "hello",
        "syncPlan",
        "syncApply",
        "exec",
        "release",
      ]);
      expect(pass.syncApplyBytes ?? 0).toBeGreaterThan(0);
      expect(pass.childS).toBeGreaterThanOrEqual(0);

      const fail = await recordRun(cli(worktree, "test", ["/bin/false"]), config, granted);
      expect(fail.rc).toBe(1);
      const lint = await recordRun(
        cli(worktree, "lint", ["/bin/sh", "-c", "exit 2"]),
        config,
        granted,
      );
      expect(lint.rc).toBe(2);
      expect(interpretExit(lint.rc, lint.stderr, "lint")).toEqual({ ran: true, timedOut: false });
      const timeoutCommand = ["sleep", "30"] as const;
      const timeout = await recordRun(cli(worktree, "test", timeoutCommand, 1), config, granted);
      expect(timeout.rc).toBe(124);
      expect(timeout.stderr.endsWith(formatTimeoutMarker(timeoutCommand, 1) + "\n")).toBe(true);

      const control = directControl(service, bearer, granted);
      const hold = await control.acquire("e2e-hold");
      try {
        const refused = await recordRun(cli(worktree, "test", ["/bin/true"]), config, granted);
        expect(refused).toMatchObject({
          rc: 75,
          stderr: formatDeferMarker("ConcurrencyCap") + "\n",
          exchanges: [],
        });
        expect(parseMarkers(refused.stderr, refused.rc).marker).toEqual({
          kind: "defer",
          reason: "ConcurrencyCap",
        });
        expect(refused.totalS).toBeGreaterThanOrEqual(4.5);
        expect(refused.verbs.release).toBeUndefined();
      } finally {
        await control.release(hold);
      }

      const priorLeases = granted.size;
      expect(priorLeases).toBe(5);
      expect(workspaces).toEqual(granted);
      const lease = await control.acquire("e2e-gc");
      try {
        expect(await gc(service, lease)).toEqual({
          removed: priorLeases,
          bytes: priorLeases * 4096,
          inodes: priorLeases * 2,
        });
        expect(workspaces).toEqual(new Set([lease.leaseId]));
      } finally {
        await control.release(lease);
      }
      await backend.removeWorkspaceTree?.(lease.leaseId);
      expect(workspaces.size).toBe(0);
    } finally {
      await service.close();
    }
  } finally {
    await Promise.all(
      [worktree, stateDir].map((path) => rm(path, { recursive: true, force: true })),
    );
  }
}, 30_000);

// Kills: treating a global flag or its value as the subcommand, or reading past the first positional.
test("podman subcommand skips global flags", () => {
  expect(
    podmanSubcommand([
      "/usr/bin/podman",
      "--root",
      "/r",
      "--runroot",
      "/rr",
      "create",
      "--name",
      "x",
    ]),
  ).toBe("create");
  expect(podmanSubcommand(["/p", "--log-level=debug", "exec", "c", "/bin/true"])).toBe("exec");
  expect(podmanSubcommand(["/p", "--root", "/r"])).toBeUndefined();
});

// Kills: a wrapper that drops arguments, logs nothing, or never execs the real binary.
test("spawn wrapper logs subcommands and forwards argv", async () => {
  const dir = await tempDirectory("podman-log");
  try {
    const { path, source } = await podmanSpawnLog(dir, "/bin/echo");
    const child = Bun.spawn([path, "--root", "/r", "--runroot", "/rr", "create", "x"], {
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr, rc] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    expect({ rc, stderr }).toEqual({ rc: 0, stderr: "" });
    expect(stdout).toContain("--root /r --runroot /rr create x");
    expect(await source.between(0, source.mark())).toEqual(["create"]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// Kills: attributing a partial line to the span where it ends, splitting one call across two spans, dropping a call whose line is unfinished at the end mark, or reading past the span's own bytes.
test("spawn spans attribute each call to the span where its line began", async () => {
  const dir = await tempDirectory("podman-spans");
  try {
    const { source } = await podmanSpawnLog(dir, "/bin/echo");
    const log = join(dir, "calls.log");
    expect(source.mark()).toBe(0);
    await appendFile(log, "podman\0create\0x\n");
    const afterCreate = source.mark();
    expect(afterCreate).toBe("podman\0create\0x\n".length);
    await appendFile(log, "podman\0start\0x\n" + "podman\0--root\0/r\0exe");
    const midLine = source.mark();
    await appendFile(log, "c\0x\n");
    const afterExec = source.mark();
    await appendFile(log, "podman\0rm\0x\npodman\0--runroot\0/rr\0ps");
    const afterRm = source.mark();
    await appendFile(log, "\0\n");
    const end = source.mark();

    expect(await source.between(0, afterCreate)).toEqual(["create"]);
    expect(await source.between(afterCreate, midLine)).toEqual(["start", "exec"]);
    expect(await source.between(midLine, afterExec)).toEqual([]);
    expect(await source.between(afterExec, afterRm)).toEqual(["rm", "ps"]);
    expect(await source.between(afterRm, end)).toEqual([]);
    expect(await source.between(midLine, midLine)).toEqual([]);
    expect(await source.between(0, end)).toEqual(["create", "start", "exec", "rm", "ps"]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// Kills: touching the spawn record other than with a constant-time mark inside a timed verb, taking the end mark before the elapsed time is stored, or parsing spans before the measured run ends.
test("timed verbs only mark offsets and spans are parsed after the run", async () => {
  const worktree = await tempDirectory("order-worktree");
  const stateDir = await tempDirectory("order-state");
  try {
    await writeFixtureRepo(worktree, undefined, { lockfile: false });
    await writeClientState(stateDir, worktree, clientId);
    const { backend, spawns } = fakeBackend();
    const events: string[] = [];
    const observed: SpawnSource = {
      mark: () => {
        events.push("mark");
        return spawns.mark();
      },
      between: (from, to) => {
        events.push("between");
        return spawns.between(from, to);
      },
    };
    const issuer = createIssuer();
    const service = await createNodeService(
      nodeDependencies(
        { backend, databasePath: join(stateDir, "node.db"), prepare: "none" },
        issuer,
      ),
    );
    try {
      const config = { service, stateDir, bearer: issuer.issue(clientId) };
      const run = await recordRun(
        cli(worktree, "test", ["/bin/true"]),
        config,
        new Set<string>(),
        observed,
      );
      expect(run.rc).toBe(0);
      const firstBetween = events.indexOf("between");
      expect(firstBetween).toBeGreaterThan(0);
      expect(events.slice(0, firstBetween).every((event) => event === "mark")).toBe(true);
      expect(events.slice(firstBetween).every((event) => event === "between")).toBe(true);
      const marks = firstBetween;
      expect(marks % 2).toBe(0);
      expect(events.length - marks).toBe(marks / 2);
      expect(run.spawns?.acquire).toEqual({ create: 1, start: 1 });
      expect(run.spawns?.exec).toEqual({ exec: 1 });
    } finally {
      await service.close();
    }
  } finally {
    await Promise.all(
      [worktree, stateDir].map((path) => rm(path, { recursive: true, force: true })),
    );
  }
}, 30_000);

// Kills: storing the verb elapsed time after the end mark, marking after the call body instead of around it, or attributing between-verb spawns to a verb.
test("a verb is bracketed by marks with its elapsed time stored before the end mark", async () => {
  const log: string[] = ["a", "b", "c"];
  const events: string[] = [];
  const record = recorder(new Set<string>(), {
    mark: () => {
      events.push(
        record.verbs.acquire === undefined ? "mark:before-elapsed" : "mark:after-elapsed",
      );
      return log.length;
    },
    between: (from, to) => {
      events.push("between");
      return Promise.resolve(log.slice(from, to));
    },
  });
  const acquire = (): Promise<ControlResult<AcquireResponse>> => {
    events.push("body");
    log.push("create", "start");
    return Promise.resolve({
      ok: true,
      data: { ok: false, reason: "ConcurrencyCap", detail: "fixture refusal" },
    });
  };
  const control = controlAdapter(
    {
      acquire,
      renew: () => Promise.reject(new Error("Unexpected renew")),
      release: () => Promise.reject(new Error("Unexpected release")),
    },
    "e2e-bearer-fixture",
    record,
  );
  log.push("before");
  await control.acquire(directRequest);
  log.push("between-verbs");
  expect(events).toEqual(["mark:before-elapsed", "body", "mark:after-elapsed"]);
  expect(await settleSpawns(record)).toEqual({ acquire: { create: 1, start: 1 } });
  expect(events.at(-1)).toBe("between");
});

// Kills: attributing a spawn to the wrong verb, dropping the per-verb count, or emitting spawn data without a source.
test("spawns are attributed per verb with the fake backend", async () => {
  const worktree = await tempDirectory("spawn-worktree");
  const stateDir = await tempDirectory("spawn-state");
  try {
    await writeFixtureRepo(worktree, undefined, { lockfile: false });
    await writeClientState(stateDir, worktree, clientId);
    const { backend, spawns } = fakeBackend();
    const issuer = createIssuer();
    const service = await createNodeService(
      nodeDependencies(
        { backend, databasePath: join(stateDir, "node.db"), prepare: "none" },
        issuer,
      ),
    );
    try {
      const granted = new Set<string>();
      const config = { service, stateDir, bearer: issuer.issue(clientId) };
      const run = await recordRun(cli(worktree, "test", ["/bin/true"]), config, granted, spawns);
      expect(run.rc).toBe(0);
      expect(run.spawns?.acquire?.["create"]).toBe(1);
      expect(run.spawns?.acquire?.["start"]).toBe(1);
      expect(run.spawns?.exec?.["exec"]).toBe(1);

      const plain = await recordRun(cli(worktree, "test", ["/bin/true"]), config, granted);
      expect(plain.rc).toBe(0);
      expect(plain.spawns).toBeUndefined();
    } finally {
      await service.close();
    }
  } finally {
    await Promise.all(
      [worktree, stateDir].map((path) => rm(path, { recursive: true, force: true })),
    );
  }
}, 30_000);

// Kills: omitting podmanSpawns when samples carry spawn data, or p50-ing over only the samples that saw a subcommand.
test("overhead report publishes per-verb podman spawn counts", () => {
  const baseline = { cycleS: 0.2, execS: 0.1 };
  const host = { parallelism: 4, podman: "podman version fixture" };
  const run = (creates: number): RunSample => ({
    ...sample(0.875),
    spawns: { acquire: { create: creates, start: 1 }, exec: { exec: 1 } },
  });
  const warm = [...Array.from({ length: 9 }, () => run(1)), run(3)];
  const report = overheadReport([sample(10), sample(12), ...warm], baseline, host);
  expect(report.podmanSpawns?.acquire).toEqual({ create: 1, start: 1 });
  expect(report.podmanSpawns?.exec).toEqual({ exec: 1 });
});

// Kills: transferring nothing across a lease, merging the two leases into one sample, or skipping the mid-run commit.
test("2000-file two-lease scenario records transferred bytes", async () => {
  const worktree = await tempDirectory("two-lease-worktree");
  const stateDir = await tempDirectory("two-lease-state");
  try {
    await writeFixtureRepo(worktree, undefined, { lockfile: false });
    await writeManyFiles(worktree, 2000);
    await writeClientState(stateDir, worktree, clientId);
    const { backend, spawns } = fakeBackend();
    const issuer = createIssuer();
    const service = await createNodeService(
      nodeDependencies(
        { backend, databasePath: join(stateDir, "node.db"), prepare: "none" },
        issuer,
      ),
    );
    try {
      const report = await twoLeaseScenario(
        worktree,
        { service, stateDir, bearer: issuer.issue(clientId) },
        new Set<string>(),
        spawns,
      );
      expect(report.schema).toBe("cell-e2e-two-lease/v1");
      expect(report.files).toBe(2000);
      expect(report.leases).toHaveLength(2);
      const [first, second] = report.leases;
      expect(first.rc).toBe(0);
      expect(second.rc).toBe(0);
      expect(first.syncApplyBytes).toBeGreaterThan(0);
      expect(second.syncApplyBytes).toBeGreaterThan(0);
      expect(first.syncApplyBytes).toBeGreaterThan(2000 * 8);
      expect(first.spawns?.acquire?.["create"]).toBe(1);
    } finally {
      await service.close();
    }
  } finally {
    await Promise.all(
      [worktree, stateDir].map((path) => rm(path, { recursive: true, force: true })),
    );
  }
}, 120_000);
