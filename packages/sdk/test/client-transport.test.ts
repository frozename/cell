import type {
  AcquireRequest,
  ExecRequest,
  HelloRequest,
  PrepareRequest,
  ReleaseRequest,
  SyncApplyRequest,
  SyncPlanRequest,
} from "@cell/contract";

import { type ClientGrant, runClient } from "@cell/sdk";
import { expect, test } from "bun:test";

import {
  argv,
  dataClient,
  grant,
  hello,
  leased,
  local,
  recordOutput,
  sourceFile,
} from "./client-fixtures.js";

type Request =
  | AcquireRequest
  | HelloRequest
  | SyncPlanRequest
  | SyncApplyRequest
  | PrepareRequest
  | ExecRequest
  | ReleaseRequest;

// Kills: substituting ad hoc transport parameters, omitting the pinned SSH target or sending a superset of the plan.
test("sends contract requests and only the planned archive entries", async () => {
  const requests: Request[] = [];
  const targets: ClientGrant["ssh"][] = [];
  const acquired = grant();
  const lockfile = { ...sourceFile, path: "bun.lock" };
  const bytes = new TextEncoder().encode("data");
  const archived: Uint8Array[] = [];
  const base = leased();
  const deps = leased(
    {},
    {
      readLocal: () =>
        Promise.resolve({
          ...local,
          allowlistedExecEnv: { LANG: "C" },
          snapshot: {
            bunVersion: "1.4.3",
            lockfile: { digest: lockfile.sha256 },
            manifest: [lockfile, sourceFile],
            entries: [
              { ...lockfile, data: bytes },
              { ...sourceFile, data: bytes },
            ],
          },
        }),
      control: {
        ...base.control,
        acquire: (request) => {
          requests.push(request);
          return Promise.resolve(acquired);
        },
        release: (request) => {
          requests.push(request);
          return Promise.resolve();
        },
      },
      connect: (grant) => {
        targets.push(grant.ssh);
        return Promise.resolve(
          dataClient({
            hello: (request) => {
              requests.push(request);
              return Promise.resolve(hello());
            },
            syncPlan: (request) => {
              requests.push(request);
              return Promise.resolve({ planId: "plan", need: ["bun.lock"], remove: [] });
            },
            syncApply: async (request, archive) => {
              requests.push(request);
              for await (const chunk of archive) archived.push(chunk);
            },
            prepare: (request) => {
              requests.push(request);
              return Promise.resolve({ cacheKey: "a".repeat(64), hit: false, secs: 0 });
            },
            exec: (request) => {
              requests.push(request);
              return Promise.resolve({ rc: 1, timedOut: false, stdout: "", stderr: "" });
            },
          }),
        );
      },
    },
  );
  const timedArgv = [...argv.slice(0, 11), "--timeout", "900", ...argv.slice(11)];
  expect(await runClient(timedArgv, deps)).toBe(1);
  expect(targets).toEqual([acquired.ssh]);
  expect(requests).toEqual([
    {
      client: "client",
      tag: "tag",
      kind: "check",
      class: "check-m",
      ttlS: 900,
      priority: 3,
      preemptible: true,
      waitMs: 5000,
      requirements: { repoKey: "repo", bun: "1.4.3" },
    },
    { verb: "hello", execToken: acquired.execToken, args: {} },
    {
      verb: "sync-plan",
      execToken: acquired.execToken,
      args: { manifest: [lockfile, sourceFile] },
    },
    { verb: "sync-apply", execToken: acquired.execToken, args: { planId: "plan", bytes: 2048 } },
    {
      verb: "prepare",
      execToken: acquired.execToken,
      args: {
        bun: "1.4.3",
        lockfileDigest: lockfile.sha256,
        gitContext: null,
      },
    },
    {
      verb: "exec",
      execToken: acquired.execToken,
      args: {
        argv: ["bun", "test"],
        cwd: ".",
        env: { LANG: "C" },
        stdin: null,
        timeoutS: 400,
        execId: deps.randomExecId(),
        outputMaxBytes: 1000,
      },
    },
    { leaseId: "lease", outcome: { rc: 1, stage: "exec" } },
  ]);
  expect(archived.reduce((total, chunk) => total + chunk.length, 0)).toBe(2048);
  expect(new TextDecoder().decode(archived[0]?.subarray(0, 8))).toBe("bun.lock");
  expect(archived[1]).toEqual(bytes);
});

// Kills: forwarding a prohibited manifest path instead of schema-validating before sync-plan.
test("rejects invalid manifest data before sending sync-plan", async () => {
  const output = recordOutput();
  const requests: SyncPlanRequest[] = [];
  const deps = leased(
    {
      syncPlan: (request) => {
        requests.push(request);
        return Promise.resolve({ planId: "plan", need: [], remove: [] });
      },
    },
    {
      ...output.sinks,
      readLocal: () =>
        Promise.resolve({
          ...local,
          snapshot: { manifest: [{ ...sourceFile, path: "node_modules" }], entries: [] },
        }),
    },
  );
  expect(await runClient(argv, deps)).toBe(75);
  expect(requests).toEqual([]);
  expect(output.stderr()).toBe("llamactl sandbox: DEFER client_error\n");
});

// Kills: using an invalid token cap from a successful-looking acquisition response.
test("rejects a malformed lease grant before connecting", async () => {
  const output = recordOutput();
  let connections = 0;
  const base = leased();
  const deps = leased(
    {},
    {
      ...output.sinks,
      control: { ...base.control, acquire: () => Promise.resolve({ ...grant(), expiresAt: 899 }) },
      connect: () => {
        connections += 1;
        return Promise.resolve(dataClient());
      },
    },
  );
  expect(await runClient(argv, deps)).toBe(75);
  expect(connections).toBe(0);
  expect(output.stderr()).toBe("llamactl sandbox: DEFER transport\n");
});
