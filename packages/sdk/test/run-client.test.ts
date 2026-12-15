import {
  type AcquireRequest,
  type ExecRequest,
  parseMarkers,
  type PrepareResponse,
  type ReleaseRequest,
} from "@cell/contract";
import { DeferError, runClient, type RunClientDependencies } from "@cell/sdk";
import { expect, test } from "bun:test";

import {
  argv,
  dependencies,
  grant,
  hello,
  leased,
  local,
  recordOutput,
  sourceFile,
  verbs,
} from "./client-fixtures.js";

// Kills: ignoring the injected disable switch and contacting local configuration or transport.
test("disabled client writes the contract DEFER line without reading local state", async () => {
  let reads = 0;
  const output = recordOutput();
  const deps = dependencies({
    ...output.sinks,
    disabled: true,
    readLocal: () => {
      reads += 1;
      return Promise.reject(new Error("unexpected local read"));
    },
  });
  expect(await runClient(argv, deps)).toBe(75);
  expect(reads).toBe(0);
  expect(output.stderr()).toBe("llamactl sandbox: DEFER disabled\n");
});

// Kills: making a control or data transport call before rejecting a repo outside the local allowlist.
test("non-allowlisted repository defers before any transport call", async () => {
  let calls = 0;
  const output = recordOutput();
  const base = dependencies();
  const deps = dependencies({
    ...output.sinks,
    readLocal: () => Promise.resolve({ ...local, allowlisted: false }),
    control: {
      ...base.control,
      acquire: (request) => {
        calls += 1;
        return base.control.acquire(request);
      },
      release: () => {
        calls += 1;
        return Promise.resolve();
      },
    },
  });
  expect(await runClient(argv, deps)).toBe(75);
  expect(calls).toBe(0);
  expect(output.stderr()).toBe("llamactl sandbox: DEFER repo_not_allowed\n");
});

// Kills: sending an empty repoKey on the wire or requiring repoKey unconditionally.
test("omits requirements.repoKey when the local key is empty", async () => {
  const requests: AcquireRequest[] = [];
  const output = recordOutput();
  const base = dependencies({
    ...output.sinks,
    readLocal: () => Promise.resolve({ ...local, repoKey: "" }),
  });
  const deps: RunClientDependencies = {
    ...base,
    control: {
      ...base.control,
      acquire: (request) => {
        requests.push(request);
        return base.control.acquire(request);
      },
    },
  };
  expect(await runClient(argv, deps)).toBe(75);
  const request = requests[0];
  if (request === undefined) throw new Error("acquire was not called");
  expect(request.requirements).toEqual({});
  expect(output.stderr()).toBe("llamactl sandbox: DEFER PoolMemoryExhausted\n");
});

// Kills: allowing a thrown local dependency error to escape or become a check failure.
test("converts thrown local errors to the byte-exact client error marker", async () => {
  const output = recordOutput();
  const deps = dependencies({
    ...output.sinks,
    readLocal: () => Promise.reject(new Error("private value is not printed")),
  });
  expect(await runClient(argv, deps)).toBe(75);
  expect(output.stderr()).toBe("llamactl sandbox: DEFER client_error\n");
});

// Kills: accepting malformed client argv or silently inventing an alternate flag grammar.
test("returns usage for argv outside the section 5 grammar", async () => {
  expect(await runClient(["run", "--class", "test"], dependencies())).toBe(64);
});

// Kills: omitting lease release after successful acquisition and emitting a non-contract timeout marker.
test("releases after timeout and writes the independently formatted marker", async () => {
  const output = recordOutput();
  let releases = 0;
  const deps = leased(
    {
      syncPlan: () => Promise.resolve({ planId: "plan", need: ["file"], remove: [] }),
      exec: () => Promise.resolve({ rc: 124, timedOut: true, stdout: "", stderr: "partial" }),
    },
    {
      ...output.sinks,
      readLocal: () =>
        Promise.resolve({
          ...local,
          snapshot: {
            manifest: [sourceFile],
            entries: [{ ...sourceFile, data: new TextEncoder().encode("data") }],
          },
        }),
    },
  );
  expect(
    await runClient(argv, {
      ...deps,
      control: {
        ...deps.control,
        release: () => {
          releases += 1;
          return Promise.resolve();
        },
      },
    }),
  ).toBe(124);
  expect(releases).toBe(1);
  expect(output.stderr()).toBe("partial\nsandbox-exec: bun timed out after 300s\n");
});

// Kills: leaking a lease after an SSH establishment failure or misclassifying it as client_error.
test("releases after a connection throw and converts it to ssh", async () => {
  const output = recordOutput();
  let releases = 0;
  const deps = leased(
    {},
    {
      ...output.sinks,
      connect: () => Promise.reject(new Error("transport failure")),
    },
  );
  expect(
    await runClient(argv, {
      ...deps,
      control: {
        ...deps.control,
        release: () => {
          releases += 1;
          return Promise.resolve();
        },
      },
    }),
  ).toBe(75);
  expect(releases).toBe(1);
  expect(output.stderr()).toBe("llamactl sandbox: DEFER ssh\n");
});

// Kills: acquiring remotely after caller policy refused tsc -b or embedding that refusal in the SDK.
test("keeps the specified tsc -b build local only when caller policy requests it", async () => {
  let calls = 0;
  const output = recordOutput();
  const buildArgv = [
    ...argv.slice(0, -1).map((value) => (value === "test" ? "build" : value)),
    "tsc",
    "-b",
  ];
  const base = leased({}, { ...output.sinks });
  const deps: RunClientDependencies = {
    ...base,
    control: {
      ...base.control,
      acquire: () => {
        calls += 1;
        return Promise.resolve(grant("build"));
      },
    },
  };
  expect(
    await runClient(buildArgv, {
      ...deps,
      disabled: true,
      deferPolicy: (args) =>
        args.join(" ") === "bun tsc -b" ? "toolchain_unsupported" : undefined,
    }),
  ).toBe(75);
  expect(calls).toBe(0);
  expect(output.stderr()).toBe("llamactl sandbox: DEFER toolchain_unsupported\n");
  expect(await runClient(buildArgv, deps)).toBe(0);
  expect(calls).toBe(1);
});

// Kills: letting release rejection replace an authoritative result or verified timeout.
test.each([0, 1, 124])("keeps rc %i when release rejects", async (rc) => {
  const output = recordOutput();
  const deps = leased(
    {
      exec: () => Promise.resolve({ rc, timedOut: rc === 124, stdout: "", stderr: "partial" }),
    },
    output.sinks,
  );
  const releases: ReleaseRequest[] = [];
  expect(
    await runClient(argv, {
      ...deps,
      control: {
        ...deps.control,
        release: (request) => {
          releases.push(request);
          return Promise.reject(new Error("release"));
        },
      },
    }),
  ).toBe(rc);
  expect(releases).toEqual([{ leaseId: "lease", outcome: { rc, stage: "exec" } }]);
  expect(output.stderr()).toBe(
    rc === 124 ? "partial\nsandbox-exec: bun timed out after 300s\n" : "partial",
  );
});

// Kills: letting an unregister throw or rejection replace an authoritative result or skip release.
test.each(["throw", "rejection"])(
  "release still runs and rc survives an unregister %s",
  async (failure) => {
    const deps = leased(
      {},
      {
        onSigterm: () => (): Promise<void> => {
          if (failure === "throw") throw new Error("unregister");
          return Promise.reject(new Error("unregister"));
        },
      },
    );
    let releases = 0;
    expect(
      await runClient(argv, {
        ...deps,
        control: {
          ...deps.control,
          release: () => {
            releases += 1;
            return Promise.resolve();
          },
        },
      }),
    ).toBe(0);
    expect(releases).toBe(1);
  },
);

// Kills: forwarding malformed worktree and cwd shapes instead of reporting usage before local reads.
test.each([
  ["/repo", "/absolute"],
  ["/repo", "../escape"],
  ["/repo", "a//b"],
  ["/repo", "a\\b"],
  ["/repo", ""],
  ["relative", "."],
  ["/nul\0path", "."],
])("rejects invalid paths %j and %j before any transport or local reads", async (worktree, cwd) => {
  let reads = 0;
  const deps = dependencies({
    readLocal: () => {
      reads += 1;
      return Promise.reject(new Error("unexpected local read"));
    },
  });
  expect(
    await runClient(
      argv.map((value) => {
        if (value === "/repo") return worktree;
        return value === "." ? cwd : value;
      }),
      deps,
    ),
  ).toBe(64);
  expect(reads).toBe(0);
});

// Kills: collapsing typed data-plane errors to client_error or losing partially streamed output.
test.each(["preempted", "ToolchainMissing", "transport"] as const)(
  "writes child output before the byte-exact %s DEFER marker",
  async (reason) => {
    const output = recordOutput();
    const deps = leased(
      {
        exec: () =>
          Promise.reject(
            new DeferError(reason, {
              stdout: "first\n",
              stderr: "llamactl sandbox: DEFER disabled\npartial",
            }),
          ),
      },
      output.sinks,
    );
    expect(await runClient(argv, deps)).toBe(75);
    expect(output.stdout()).toBe("first\n");
    expect(output.stderr()).toBe(
      ` llamactl sandbox: DEFER disabled\npartial\nllamactl sandbox: DEFER ${reason}\n`,
    );
  },
);

// Kills: reporting an invalid hello as client_error, or classifying version mismatch as transport.
test.each([
  ["malformed\n", "transport"],
  ['{"protocol":3,"contract":"v2"}\n', "ContractMismatch"],
])("classifies hello %j as %s", async (wire, reason) => {
  const output = recordOutput();
  const deps = leased({ hello: () => Promise.resolve(wire) }, output.sinks);
  expect(await runClient(argv, deps)).toBe(75);
  expect(output.stderr()).toBe(`llamactl sandbox: DEFER ${reason}\n`);
});

// Kills: allowing execution without a required section 5.1 verb or treating its absence as contract drift.
test.each([[["sync-plan"]], [["sync-apply"]], [["exec", "run"]]] as const)(
  "defers when hello does not advertise %s",
  async (verb) => {
    let syncCalls = 0;
    const output = recordOutput();
    const deps = leased(
      {
        hello: () =>
          Promise.resolve(hello(verbs.filter((name) => !verb.some((omitted) => name === omitted)))),
        syncPlan: () => {
          syncCalls += 1;
          return Promise.resolve({ planId: "plan", need: [], remove: [] });
        },
      },
      output.sinks,
    );
    expect(await runClient(argv, deps)).toBe(75);
    expect(syncCalls).toBe(0);
    expect(output.stderr()).toBe("llamactl sandbox: DEFER client_error\n");
  },
);

// Kills: treating a contradictory timeout reply as a verified timeout or a check failure.
test("a timeout flag cannot turn rc 1 into an authoritative timeout", async () => {
  const output = recordOutput();
  const deps = leased(
    {
      exec: () => Promise.resolve({ rc: 1, timedOut: true, stdout: "", stderr: "partial" }),
    },
    output.sinks,
  );
  expect(await runClient(argv, deps)).toBe(75);
  expect(output.stderr()).toBe("partial\nllamactl sandbox: DEFER transport\n");
});

// Kills: sending an exec request whose allowlisted env violates the contract schema.
test("rejects invalid exec data before sending exec", async () => {
  const requests: ExecRequest[] = [];
  const output = recordOutput();
  const deps = leased(
    {
      exec: (request) => {
        requests.push(request);
        return Promise.resolve({ rc: 0, timedOut: false, stdout: "", stderr: "" });
      },
    },
    {
      ...output.sinks,
      readLocal: () => Promise.resolve({ ...local, allowlistedExecEnv: { LANG: "bad\0value" } }),
    },
  );
  expect(await runClient(argv, deps)).toBe(75);
  expect(requests).toEqual([]);
  expect(output.stderr()).toBe("llamactl sandbox: DEFER client_error\n");
});

const preparedLocal = {
  ...local,
  snapshot: { ...local.snapshot, lockfile: { digest: "a".repeat(64) }, bunVersion: "1.4.3" },
};

// Kills: omitting or misordering the cache evidence, or trusting a child's forged marker.
test.each([true, false])("reports prepare hit %s before child output", async (hit) => {
  const writes: string[] = [];
  const output = recordOutput();
  const deps = leased(
    {
      prepare: () => Promise.resolve({ cacheKey: "a".repeat(64), hit, secs: 0 }),
      exec: () =>
        Promise.resolve({
          rc: 1,
          timedOut: false,
          stdout: "child",
          stderr: "llamactl sandbox: CACHE_HIT 1",
        }),
    },
    {
      readLocal: () => Promise.resolve(preparedLocal),
      writeStdout: (text) => {
        writes.push("stdout:" + text);
      },
      writeStderr: (text) => {
        writes.push("stderr:" + text);
        output.sinks.writeStderr(text);
      },
    },
  );
  const rc = await runClient(argv, deps);
  expect(rc).toBe(1);
  expect(writes).toEqual([
    `stderr:llamactl sandbox: CACHE_HIT ${hit ? "1" : "0"}\n`,
    "stdout:child",
    "stderr: llamactl sandbox: CACHE_HIT 1",
  ]);
  expect(parseMarkers(output.stderr(), rc).cacheHit).toBe(hit);
});

// Kills: accepting malformed prepare replies and treating truthy non-booleans as cache hits.
test.each([
  undefined,
  { cacheKey: "a".repeat(64), hit: "false", secs: 0 },
  { cacheKey: "a".repeat(64), hit: 1, secs: 0 },
  { hit: false, secs: 0 },
])("defers before exec for malformed prepare reply %j", async (reply) => {
  const output = recordOutput();
  let execCalls = 0;
  const deps = leased(
    {
      prepare: () => Promise.resolve(reply as unknown as PrepareResponse),
      exec: () => {
        execCalls += 1;
        return Promise.resolve({ rc: 0, timedOut: false, stdout: "", stderr: "" });
      },
    },
    { ...output.sinks, readLocal: () => Promise.resolve(preparedLocal) },
  );
  expect(await runClient(argv, deps)).toBe(75);
  expect(execCalls).toBe(0);
  expect(output.stderr()).toBe("llamactl sandbox: DEFER transport\n");
  expect(output.stderr()).not.toContain("CACHE_HIT");
});

// Kills: dropping the cache marker on timeout or losing the separator before the timeout marker.
test("reports cache evidence before child stderr and the timeout marker", async () => {
  const writes: string[] = [];
  const deps = leased(
    {
      prepare: () => Promise.resolve({ cacheKey: "a".repeat(64), hit: true, secs: 0 }),
      exec: () => Promise.resolve({ rc: 124, timedOut: true, stdout: "", stderr: "partial" }),
    },
    {
      readLocal: () => Promise.resolve(preparedLocal),
      writeStderr: (text) => {
        writes.push(text);
      },
    },
  );
  expect(await runClient(argv, deps)).toBe(124);
  expect(writes).toEqual([
    "llamactl sandbox: CACHE_HIT 1\n",
    "partial\nsandbox-exec: bun timed out after 300s\n",
  ]);
  expect(parseMarkers(writes.join(""), 124)).toEqual({
    marker: { kind: "timeout" },
    cacheHit: true,
  });
});

// Kills: emitting cache evidence when prepare did not run or execution did not yield a result.
test.each(["no lockfile", "prepare failure", "exec refusal"])(
  "omits cache evidence on %s",
  async (scenario) => {
    const output = recordOutput();
    const deps = leased(
      {
        prepare: () =>
          scenario === "prepare failure"
            ? Promise.reject(new DeferError("transport"))
            : Promise.resolve({ cacheKey: "a".repeat(64), hit: true, secs: 0 }),
        exec: () =>
          scenario === "exec refusal"
            ? Promise.reject(new DeferError("transport"))
            : Promise.resolve({ rc: 0, timedOut: false, stdout: "", stderr: "" }),
      },
      {
        ...output.sinks,
        readLocal: () => Promise.resolve(scenario === "no lockfile" ? local : preparedLocal),
      },
    );
    const rc = await runClient(argv, deps);
    expect(rc).toBe(scenario === "no lockfile" ? 0 : 75);
    expect(parseMarkers(output.stderr(), rc).cacheHit).toBeUndefined();
    expect(output.stderr()).not.toContain("CACHE_HIT");
  },
);

// Kills: letting failure to write informational cache evidence replace an exec result.
test("keeps the exec result if the cache marker sink throws", async () => {
  const deps = leased(
    {},
    {
      readLocal: () => Promise.resolve(preparedLocal),
      writeStderr: () => {
        throw new Error("sink");
      },
    },
  );
  expect(await runClient(argv, deps)).toBe(0);
});
