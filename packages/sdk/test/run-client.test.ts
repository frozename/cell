import { runClient, type RunClientDependencies } from "@cell/sdk";
import { expect, test } from "bun:test";

const argv = [
  "run",
  "--worktree",
  "/repo",
  "--cwd",
  ".",
  "--class",
  "test",
  "--local",
  "defer",
  "--shadow",
  "never",
  "--tag",
  "tag",
  "--",
  "bun",
  "test",
];

function dependencies(overrides: Partial<RunClientDependencies> = {}): RunClientDependencies {
  return {
    control: {
      acquire: () => Promise.resolve({ refusal: "PoolMemoryExhausted" }),
      release: () => Promise.resolve(),
      renew: () => Promise.reject(new Error("unexpected renewal")),
    },
    connect: () => Promise.reject(new Error("unexpected connection")),
    readLocal: () =>
      Promise.resolve({
        client: "client",
        repoKey: "repo",
        allowlisted: true,
        disabled: false,
        environment: {},
        snapshot: { manifest: [], entries: [] },
      }),
    disabled: false,
    now: () => 0,
    sleep: () => Promise.resolve(false),
    randomExecId: () => "0123456789abcdef0123456789abcdef",
    writeStdout: () => undefined,
    writeStderr: () => undefined,
    onSignal: () => () => undefined,
    ...overrides,
  };
}

// Kills: ignoring the injected disable switch and contacting local configuration or transport.
test("disabled client writes the contract DEFER line without reading local state", async () => {
  let reads = 0;
  const output: string[] = [];
  const deps = dependencies({
    disabled: true,
    readLocal: () => {
      reads += 1;
      return Promise.reject(new Error("unexpected local read"));
    },
    writeStderr: (text) => output.push(text),
  });
  expect(await runClient(argv, deps)).toBe(75);
  expect(reads).toBe(0);
  expect(output.join("")).toBe("llamactl sandbox: DEFER disabled\n");
});

// Kills: making a control or data transport call before rejecting a repo outside the local allowlist.
test("non-allowlisted repository defers before any transport call", async () => {
  let calls = 0;
  const output: string[] = [];
  const deps = dependencies({
    readLocal: () =>
      Promise.resolve({
        client: "client",
        repoKey: "repo",
        allowlisted: false,
        disabled: false,
        environment: {},
        snapshot: { manifest: [], entries: [] },
      }),
    control: {
      acquire: () => {
        calls += 1;
        return Promise.resolve({ refusal: "unused" });
      },
      release: () => {
        calls += 1;
        return Promise.resolve();
      },
      renew: () => Promise.reject(new Error("unexpected renewal")),
    },
    writeStderr: (text) => output.push(text),
  });
  expect(await runClient(argv, deps)).toBe(75);
  expect(calls).toBe(0);
  expect(output.join("")).toBe("llamactl sandbox: DEFER repo_not_allowed\n");
});

// Kills: allowing a thrown local dependency error to escape or become a check failure.
test("converts thrown local errors to the byte-exact client error marker", async () => {
  const output: string[] = [];
  const deps = dependencies({
    readLocal: () => Promise.reject(new Error("private value is not printed")),
    writeStderr: (text) => output.push(text),
  });
  expect(await runClient(argv, deps)).toBe(75);
  expect(output.join("")).toBe("llamactl sandbox: DEFER client_error\n");
});

// Kills: accepting malformed client argv or silently inventing an alternate flag grammar.
test("returns usage for argv outside the section 5 grammar", async () => {
  expect(await runClient(["run", "--class", "test"], dependencies())).toBe(64);
});

// Kills: omitting lease release after successful acquisition and emitting a non-contract timeout marker.
test("releases after timeout and writes the independently formatted marker", async () => {
  const output: string[] = [];
  let releases = 0;
  const deps = dependencies({
    control: {
      acquire: () =>
        Promise.resolve({
          leaseId: "lease",
          execToken: "token",
          expiresAt: 900,
          tokenIssuedAt: 0,
          tokenExpiresAt: 900,
          limits: { timeoutS: 400, outputMaxBytes: 1000 },
        }),
      release: () => {
        releases += 1;
        return Promise.resolve();
      },
      renew: () => Promise.reject(new Error("unexpected renewal")),
    },
    connect: () =>
      Promise.resolve({
        hello: () =>
          Promise.resolve(
            JSON.stringify({
              protocol: 3,
              contract: "v1",
              flavour: "linux-container",
              toolchains: { bun: [] },
              root: "/workspace",
              verbs: ["hello", "version", "sync-plan", "sync-apply", "exec", "run"],
            }) + "\n",
          ),
        syncPlan: () => Promise.resolve({ planId: "plan", need: ["file"] }),
        syncApply: () => Promise.resolve(),
        prepare: () => Promise.resolve(),
        exec: () => Promise.resolve({ rc: 124, timedOut: true, stdout: "", stderr: "partial" }),
      }),
    readLocal: () =>
      Promise.resolve({
        client: "client",
        repoKey: "repo",
        allowlisted: true,
        disabled: false,
        environment: {},
        snapshot: { manifest: [], entries: [{ path: "file", payload: "data" }] },
      }),
    writeStderr: (text) => output.push(text),
  });
  expect(await runClient(argv, deps)).toBe(124);
  expect(releases).toBe(1);
  expect(output.join("")).toBe("partial\nsandbox-exec: bun timed out after 300s\n");
});

// Kills: leaking a lease after a post-acquire transport exception.
test("releases after a transport throw and converts it to client_error", async () => {
  const output: string[] = [];
  let releases = 0;
  const deps = dependencies({
    control: {
      acquire: () =>
        Promise.resolve({
          leaseId: "lease",
          execToken: "token",
          expiresAt: 900,
          tokenIssuedAt: 0,
          tokenExpiresAt: 900,
          limits: { timeoutS: 400, outputMaxBytes: 1000 },
        }),
      release: () => {
        releases += 1;
        return Promise.resolve();
      },
      renew: () => Promise.reject(new Error("unexpected renewal")),
    },
    connect: () => Promise.reject(new Error("transport failure")),
    writeStderr: (text) => output.push(text),
  });
  expect(await runClient(argv, deps)).toBe(75);
  expect(releases).toBe(1);
  expect(output.join("")).toBe("llamactl sandbox: DEFER client_error\n");
});

// Kills: skipping lease release or signal forwarding when the injected SIGTERM handler fires.
test("forwards SIGTERM and releases the lease", async () => {
  let releases = 0;
  let signals = 0;
  const output: string[] = [];
  const deps = dependencies({
    control: {
      acquire: () =>
        Promise.resolve({
          leaseId: "lease",
          execToken: "token",
          expiresAt: 900,
          tokenIssuedAt: 0,
          tokenExpiresAt: 900,
          limits: { timeoutS: 400, outputMaxBytes: 1000 },
        }),
      release: () => {
        releases += 1;
        return Promise.resolve();
      },
      renew: () => Promise.reject(new Error("unexpected renewal")),
    },
    connect: () =>
      Promise.resolve({
        hello: () =>
          Promise.resolve(
            JSON.stringify({
              protocol: 3,
              contract: "v1",
              flavour: "linux-container",
              toolchains: { bun: [] },
              root: "/workspace",
              verbs: ["hello", "version", "sync-plan", "sync-apply", "exec", "run", "signal"],
            }) + "\n",
          ),
        syncPlan: () => Promise.resolve({ planId: "plan", need: [] }),
        syncApply: () => Promise.resolve(),
        prepare: () => Promise.resolve(),
        signal: () => {
          signals += 1;
          return Promise.resolve();
        },
        exec: () => Promise.resolve({ rc: 143, timedOut: false, stdout: "", stderr: "" }),
      }),
    onSignal: (handler) => {
      handler();
      return (): void => undefined;
    },
    writeStderr: (text) => output.push(text),
  });
  expect(await runClient(argv, deps)).toBe(75);
  expect(signals).toBe(1);
  expect(releases).toBe(1);
  expect(output.join("")).toBe("llamactl sandbox: DEFER client_error\n");
});

// Kills: deferring every build or remotely executing the contract-pinned tsc -b exception.
test("keeps the specified tsc -b build local before acquiring", async () => {
  let calls = 0;
  const buildArgv = [
    "run",
    "--worktree",
    "/repo",
    "--cwd",
    ".",
    "--class",
    "build",
    "--local",
    "defer",
    "--shadow",
    "never",
    "--tag",
    "tag",
    "--",
    "bun",
    "tsc",
    "-b",
  ];
  const deps = dependencies({
    control: {
      acquire: () => {
        calls += 1;
        return Promise.resolve({ refusal: "unused" });
      },
      release: () => Promise.resolve(),
      renew: () => Promise.reject(new Error("unexpected renewal")),
    },
  });
  expect(await runClient(buildArgv, deps)).toBe(75);
  expect(calls).toBe(0);
});
