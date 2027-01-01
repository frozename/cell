import {
  type AcquireRequest,
  type DataPlaneVerb,
  EXPORT_MAX_BYTES,
  EXPORT_MAX_FILES,
  type ExportOutputs,
  type ExportPlanResponse,
  type ReleaseRequest,
  type RenewRequest,
} from "@cell/contract";
import { readExportTar } from "@cell/contract/untrusted";
import {
  type ClientExportRead,
  type ClientGrant,
  DeferError,
  type RunClientDependencies,
  runClientOutcome,
} from "@cell/sdk";
import { expect, test } from "bun:test";

import { oneChunk } from "../src/export-reply.js";
import {
  argv,
  dataClient,
  execToken,
  exportTar,
  grant,
  hello,
  leased,
  local,
  recordOutput,
  verbs,
} from "./client-fixtures.js";

type DataClient = Awaited<ReturnType<RunClientDependencies["connect"]>>;

const exportVerbs: readonly DataPlaneVerb[] = [...verbs, "export-plan", "export-read"];
const outputs: ExportOutputs = {
  paths: [".cell-export/a.txt", ".cell-export/b.txt"],
  maxBytes: EXPORT_MAX_BYTES,
  maxFiles: EXPORT_MAX_FILES,
};
const exported = await exportTar(
  outputs.paths.map((path) => ({ path, data: new TextEncoder().encode(path) })),
);
const verified: ClientExportRead = {
  ...exported.line,
  body: exported.body,
  members: await readExportTar(oneChunk(exported.body)),
};

function exportGrant(granted: readonly DataPlaneVerb[] = exportVerbs): ClientGrant {
  return { ...grant(), execToken: execToken(0, 900, "check", granted) };
}

type Recorder = {
  readonly events: string[];
  readonly acquires: AcquireRequest[];
  readonly releases: ReleaseRequest[];
  readonly deps: (
    data?: Partial<DataClient>,
    overrides?: Partial<RunClientDependencies>,
  ) => RunClientDependencies;
};

function recorder(lease: ClientGrant = exportGrant(), advertised = exportVerbs): Recorder {
  const events: string[] = [];
  const acquires: AcquireRequest[] = [];
  const releases: ReleaseRequest[] = [];
  return {
    events,
    acquires,
    releases,
    deps: (data = {}, overrides = {}): RunClientDependencies => {
      const base = leased({}, overrides);
      const client = dataClient({
        hello: () => Promise.resolve(hello(advertised)),
        exec: () => {
          events.push("exec");
          return Promise.resolve({ rc: 3, timedOut: false, stdout: "out\n", stderr: "err\n" });
        },
        exportPlan: () => {
          events.push("export-plan");
          return Promise.resolve(exported.plan);
        },
        exportRead: () => {
          events.push("export-read");
          return Promise.resolve(verified);
        },
        ...data,
      });
      return {
        ...base,
        control: {
          ...base.control,
          acquire: (request): Promise<ClientGrant> => {
            acquires.push(request);
            return Promise.resolve(lease);
          },
          release: (request): Promise<void> => {
            events.push("release");
            releases.push(request);
            return Promise.resolve();
          },
        },
        connect: () => Promise.resolve(client),
      };
    },
  };
}

// Kills: declaring outputs, calling an export verb or adding an export field when the caller did not opt in.
test("without the opt-in the run declares no outputs and exports nothing", async () => {
  const run = recorder();
  const output = recordOutput();
  const outcome = await runClientOutcome(argv, run.deps({}, output.sinks));
  expect(outcome.rc).toBe(3);
  expect("export" in outcome).toBe(false);
  expect(run.acquires.map((request) => "outputs" in request)).toEqual([false]);
  expect(run.events).toEqual(["exec", "release"]);
  expect(output.stdout()).toBe("out\n");
  expect(output.stderr()).toBe("err\n");
});

// Kills: dropping the declaration from acquire, exporting before exec or after release, reading a subset of the plan, or skipping export after a failed exec (rc 3).
test("the opt-in declares outputs, then plans and reads after exec and before release", async () => {
  const run = recorder();
  const reads: string[][] = [];
  const output = recordOutput();
  const outcome = await runClientOutcome(
    argv,
    run.deps(
      {
        exportRead: (request) => {
          run.events.push("export-read");
          reads.push([...request.args.paths]);
          return Promise.resolve(verified);
        },
      },
      { ...output.sinks, export: { outputs } },
    ),
  );
  expect(run.acquires.map((request) => request.outputs)).toEqual([outputs]);
  expect(run.events).toEqual(["exec", "export-plan", "export-read", "release"]);
  expect(reads).toEqual([outputs.paths]);
  expect(outcome).toMatchObject({ rc: 3, deferReason: undefined, stdout: "out\n" });
  expect(outcome.export).toEqual({ plan: exported.plan, read: verified });
  expect(run.releases.map(({ outcome: lease }) => lease)).toEqual([{ rc: 3, stage: "exec" }]);
});

// Kills: sending export-read with an empty selection when the plan found none of the declared files.
test("an empty plan reads nothing", async () => {
  const run = recorder();
  const empty: ExportPlanResponse = { files: [], totalBytes: 0, totalFiles: 0 };
  const outcome = await runClientOutcome(
    argv,
    run.deps(
      {
        exportPlan: () => {
          run.events.push("export-plan");
          return Promise.resolve(empty);
        },
      },
      { export: { outputs } },
    ),
  );
  expect(run.events).toEqual(["exec", "export-plan", "release"]);
  expect(outcome.export).toEqual({ plan: empty, read: undefined });
});

// Kills: treating one side of the grant as enough, or checking the export verbs only after exec.
test.each([
  { name: "hello", lease: exportGrant(), advertised: verbs },
  { name: "claims", lease: exportGrant(verbs), advertised: exportVerbs },
] as const)("declared outputs without the verbs in $name defer before exec", async (row) => {
  const run = recorder(row.lease, row.advertised);
  const outcome = await runClientOutcome(argv, run.deps({}, { export: { outputs } }));
  expect(outcome).toMatchObject({ rc: 75, deferReason: "client_error" });
  expect(outcome.stderr).toBe("llamactl sandbox: DEFER client_error\n");
  expect(run.events).toEqual(["release"]);
});

// Kills: sending outputs for a build acquire instead of refusing it locally before the control plane.
test("the opt-in on a build run defers before acquire", async () => {
  const run = recorder();
  const build = argv.map((value, index) => (index === 6 ? "build" : value));
  const outcome = await runClientOutcome(build, run.deps({}, { export: { outputs } }));
  expect(outcome).toMatchObject({ rc: 75, deferReason: "client_error" });
  expect(run.acquires).toEqual([]);
});

// Kills: skipping release on a read failure, dropping the exec output, or dropping the node's refusal code from the outcome.
test("a read failure defers with the exec output and still releases the lease", async () => {
  const run = recorder();
  const output = recordOutput();
  const outcome = await runClientOutcome(
    argv,
    run.deps(
      {
        exportRead: () => {
          run.events.push("export-read");
          return Promise.reject(new DeferError("client_error", {}, "quota"));
        },
      },
      { ...output.sinks, export: { outputs } },
    ),
  );
  expect(outcome).toMatchObject({
    rc: 75,
    deferReason: "client_error",
    deferRefusal: "quota",
    stdout: "out\n",
  });
  expect(outcome.stderr).toBe("err\nllamactl sandbox: DEFER client_error\n");
  expect("export" in outcome).toBe(false);
  expect(run.events).toEqual(["exec", "export-plan", "export-read", "release"]);
  expect(run.releases.map(({ outcome: lease }) => lease)).toEqual([{ rc: 3, stage: "exec" }]);
});

// Kills: classifying an unexpected export failure as anything other than transport.
test("an untyped export failure defers as transport", async () => {
  const run = recorder();
  const outcome = await runClientOutcome(
    argv,
    run.deps({ exportPlan: () => Promise.reject(new Error("broken")) }, { export: { outputs } }),
  );
  expect(outcome).toMatchObject({ rc: 75, deferReason: "transport" });
  expect("deferRefusal" in outcome).toBe(false);
  expect(run.events).toEqual(["exec", "release"]);
});

// Kills: skipping export when the exec timed out, so a timed-out check loses the outputs it left.
test("a timed-out exec still exports and keeps its timeout marker", async () => {
  const run = recorder();
  const outcome = await runClientOutcome(
    argv,
    run.deps(
      {
        exec: () => {
          run.events.push("exec");
          return Promise.resolve({ rc: 124, timedOut: true, stdout: "", stderr: "" });
        },
      },
      { export: { outputs } },
    ),
  );
  expect(outcome).toMatchObject({ rc: 124, deferReason: undefined });
  expect(outcome.stderr).toBe("sandbox-exec: bun timed out after 300s\n");
  expect(outcome.export).toEqual({ plan: exported.plan, read: verified });
  expect(run.events).toEqual(["exec", "export-plan", "export-read", "release"]);
});

// Kills: writing the cache evidence only after a successful export, so a failed export drops it.
test("a failed export still reports the prepare cache evidence before the defer", async () => {
  const run = recorder();
  const preparedLocal = {
    ...local,
    snapshot: { ...local.snapshot, lockfile: { digest: "a".repeat(64) }, bunVersion: "1.4.3" },
  };
  const outcome = await runClientOutcome(
    argv,
    run.deps(
      { exportPlan: () => Promise.reject(new DeferError("client_error", {}, "reject")) },
      { export: { outputs }, readLocal: () => Promise.resolve(preparedLocal) },
    ),
  );
  expect(outcome).toMatchObject({ rc: 75, deferReason: "client_error", deferRefusal: "reject" });
  expect(outcome.stderr).toBe(
    "llamactl sandbox: CACHE_HIT 0\nerr\nllamactl sandbox: DEFER client_error\n",
  );
});

// Kills: stopping lease renewal once exec returns, so a long export read outlives the lease.
test("renewal continues while the export read is in flight", async () => {
  const run = recorder();
  const sleeps: (() => void)[] = [];
  const renewals: RenewRequest[] = [];
  let now = 0;
  const outcome = await runClientOutcome(
    argv,
    run.deps(
      {
        exportRead: async () => {
          for (const wake of sleeps.splice(0)) wake();
          await new Promise((resolve) => setTimeout(resolve, 0));
          run.events.push(`export-read after ${String(renewals.length)} renewals`);
          return verified;
        },
      },
      {
        export: { outputs },
        nowEpochS: () => now,
        sleep: (delayMs) =>
          new Promise((resolve) => {
            sleeps.push(() => {
              now += delayMs / 1000;
              resolve();
            });
          }),
        control: {
          acquire: () => Promise.resolve(exportGrant()),
          release: () => Promise.resolve(),
          renew: (request) => {
            renewals.push(request);
            return Promise.resolve({ ok: false, reason: "Expired" });
          },
        },
      },
    ),
  );
  expect(outcome.rc).toBe(3);
  expect(run.events).toContain("export-read after 1 renewals");
  expect(renewals).toEqual([{ leaseId: "lease", ttlS: 900 }]);
});

// Kills: trusting a plan that names a path the run never declared and reading it.
test("a plan naming an undeclared path defers as transport before any read", async () => {
  const run = recorder();
  const undeclared = await exportTar(
    [".cell-export/a.txt", ".cell-export/c.txt"].map((path) => ({
      path,
      data: new TextEncoder().encode(path),
    })),
  );
  const output = recordOutput();
  const outcome = await runClientOutcome(
    argv,
    run.deps(
      {
        exportPlan: () => {
          run.events.push("export-plan");
          return Promise.resolve(undeclared.plan);
        },
      },
      { ...output.sinks, export: { outputs } },
    ),
  );
  expect(outcome).toMatchObject({ rc: 75, deferReason: "transport", stdout: "out\n" });
  expect(outcome.stderr).toBe("err\nllamactl sandbox: DEFER transport\n");
  expect("export" in outcome).toBe(false);
  expect(run.events).toEqual(["exec", "export-plan", "release"]);
});

type SigtermFake = {
  readonly deliver: () => void;
  readonly onSigterm: RunClientDependencies["onSigterm"];
};

/** A registered handler replaces the default exit; once unregistered, a delivery reaches nothing. */
function sigtermFake(events: string[]): SigtermFake {
  let handler: (() => void) | undefined;
  return {
    deliver: (): void => {
      handler?.();
    },
    onSigterm: (registered) => {
      handler = registered;
      return (): void => {
        events.push("unregister");
        handler = undefined;
      };
    },
  };
}

// Kills: unregistering the SIGTERM handler when exec returns, or waiting out the read after one.
test("a SIGTERM during the export read defers without waiting and still releases the lease", async () => {
  const run = recorder();
  const sigterm = sigtermFake(run.events);
  const output = recordOutput();
  const outcome = await runClientOutcome(
    argv,
    run.deps(
      {
        exportRead: async () => {
          run.events.push("export-read");
          sigterm.deliver();
          await Bun.sleep(20);
          return verified;
        },
      },
      { ...output.sinks, export: { outputs }, onSigterm: sigterm.onSigterm },
    ),
  );
  expect(outcome).toMatchObject({ rc: 75, deferReason: "client_error", stdout: "out\n" });
  expect(outcome.stderr).toBe("err\nllamactl sandbox: DEFER client_error\n");
  expect("export" in outcome).toBe(false);
  expect(run.events).toEqual(["exec", "export-plan", "export-read", "unregister", "release"]);
  expect(run.releases.map(({ outcome: lease }) => lease)).toEqual([{ rc: 3, stage: "exec" }]);
});

// Kills: treating a SIGTERM forwarded during exec as an interruption of the export that follows.
test("a SIGTERM during exec is forwarded and the export still completes", async () => {
  const run = recorder();
  const sigterm = sigtermFake(run.events);
  const signals: string[] = [];
  const outcome = await runClientOutcome(
    argv,
    run.deps(
      {
        exec: () => {
          run.events.push("exec");
          sigterm.deliver();
          return Promise.resolve({ rc: 143, timedOut: false, stdout: "", stderr: "" });
        },
        signal: (request) => {
          signals.push(request.args.sig);
          return Promise.resolve();
        },
      },
      { export: { outputs }, onSigterm: sigterm.onSigterm },
    ),
  );
  expect(outcome).toMatchObject({ rc: 143, deferReason: undefined });
  expect(outcome.export).toEqual({ plan: exported.plan, read: verified });
  expect(signals).toEqual(["SIGTERM"]);
  expect(run.events).toEqual(["exec", "export-plan", "export-read", "unregister", "release"]);
});
