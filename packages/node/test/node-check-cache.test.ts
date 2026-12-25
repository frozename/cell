import type { AcquireRequest } from "@cell/contract";

import { SyncPlanResponseSchema } from "@cell/contract";
import { expect, test } from "bun:test";

import {
  createNodeService,
  type NodeService,
  type NodeServiceDependencies,
  NodeServiceError,
} from "../src/index.js";
import { acquireInput } from "./control-fixtures.js";
import { execArgs } from "./data-plane-fixtures.js";
import { FakeDependencyPreparer } from "./dependency-fakes.js";
import { temporaryDatabase } from "./fixtures.js";
import { configure, exchange, lease, type ServiceConfig } from "./node-service-fixture.js";

const { imageDigest } = new FakeDependencyPreparer().platform;
const leaseImage = `registry.example.org/check@${imageDigest}`;
const report = configure("unused").deps.hostReport();
const limits = { maxEntries: 8, maxBytes: 1 << 16 };
const checkCache = { mode: "shadow", ...limits } as const;

interface Started {
  readonly service: NodeService;
  readonly f: ServiceConfig;
  [Symbol.asyncDispose](): Promise<void>;
}

/** A node on an amd64 host whose lease image is the one its units report. */
async function start(overrides: Partial<NodeServiceDependencies> = {}): Promise<Started> {
  const db = temporaryDatabase();
  const f = configure(db.path);
  f.controls.dependencies = new FakeDependencyPreparer();
  f.controls.exitRc = 0;
  const service = await createNodeService({
    ...f.deps,
    hostReport: () => ({ ...report, arch: "amd64" }),
    runtimeOptions: () => ({ image: leaseImage }),
    ...overrides,
  });
  return {
    service,
    f,
    async [Symbol.asyncDispose](): Promise<void> {
      await service.close();
      db[Symbol.dispose]();
    },
  };
}

type Grant = Awaited<ReturnType<typeof lease>>;

let checks = 0;

// An exec leaves the workspace unready, so every check follows its own sync as a client's does.
async function check(
  service: NodeService,
  grant: Grant,
  { client = "client", rc = 0 } = {},
): Promise<{ sshExit: number; stdout: string }> {
  const planned = await exchange(service, grant, "sync-plan", { manifest: [] }, undefined, client);
  const { planId } = SyncPlanResponseSchema.parse(JSON.parse(planned.stdout.toString()));
  const body = new Uint8Array(1024);
  const apply = { planId, bytes: body.byteLength };
  const applied = await exchange(service, grant, "sync-apply", apply, body, client);
  expect(applied).toMatchObject({ sshExit: 0, stderr: "" });
  const args = { ...execArgs, execId: `check-${String((checks += 1))}`, stdin: "b3V0" };
  const { sshExit, stdout, stderr } = await exchange(
    service,
    grant,
    "exec",
    args,
    undefined,
    client,
  );
  expect(stderr).toStartWith(`@@SANDBOX-RC ${String(rc)} `);
  return { sshExit, stdout: stdout.toString() };
}

const passed = { sshExit: 0, stdout: "out" };

// Kills: turning the shadow cache on by default, or reporting a section for it while it is off.
test("a default node neither reports nor consults a check cache", async () => {
  await using node = await start();
  const grant = await lease(node.service, node.f);
  expect(await check(node.service, grant)).toEqual(passed);
  expect(await check(node.service, grant)).toEqual(passed);
  expect(node.service.snapshot()).not.toHaveProperty("checkCache");
  expect(node.f.controls.completeInspections).toBe(0);
  expect(node.f.controls.received).toHaveLength(2);
});

// Kills: not wiring the option to the lease runtime, not counting an outcome, or serving a hit.
test("a shadowing node counts a repeated identical check as a match and still runs it", async () => {
  await using node = await start({ checkCache });
  expect(node.service.snapshot().checkCache).toEqual({ miss: 0, match: 0, mismatch: 0 });
  const grant = await lease(node.service, node.f);
  for (let round = 0; round < 3; round += 1) {
    expect(await check(node.service, grant)).toEqual(passed);
  }
  expect(node.service.snapshot().checkCache).toEqual({ miss: 1, match: 2, mismatch: 0 });
  expect(node.f.controls.received).toHaveLength(3);
});

// Kills: counting a check whose fresh result differs from the recorded pass as anything but a mismatch.
test("a check that stops passing on the same inputs counts one mismatch", async () => {
  await using node = await start({ checkCache });
  const grant = await lease(node.service, node.f);
  await check(node.service, grant);
  node.f.controls.exitRc = 1;
  expect(await check(node.service, grant, { rc: 1 })).toEqual({ ...passed, sshExit: 1 });
  expect(node.service.snapshot().checkCache).toEqual({ miss: 1, match: 0, mismatch: 1 });
});

function acquireAs(client: string): AcquireRequest {
  return { ...acquireInput, client };
}

// Kills: one cache per lease instead of one per node, or a scope that is not the lease's client.
test("one cache spans a client's leases and never crosses clients", async () => {
  await using node = await start({ checkCache });
  const run = async (client: string): Promise<void> => {
    const grant = await lease(node.service, node.f, acquireAs(client));
    expect(await check(node.service, grant, { client })).toEqual(passed);
    await node.service.control.release(node.f.base.auth({ leaseId: grant.leaseId }, { client }));
  };
  await run("client");
  await run("other");
  expect(node.service.snapshot().checkCache).toEqual({ miss: 2, match: 0, mismatch: 0 });
  await run("client");
  expect(node.service.snapshot().checkCache).toEqual({ miss: 2, match: 1, mismatch: 0 });
});

// Kills: echoing the unit's platform back as the node's toolchain, which would make the comparison
// between the two agree with itself.
test.each<[string, { image?: string; arch?: string; os?: "darwin" }]>([
  ["another image", { image: `example@sha256:${"f".repeat(64)}` }],
  ["an image without a digest", { image: "example:latest" }],
  ["no image", {}],
  ["another architecture", { image: leaseImage, arch: "arm64" }],
  ["another OS", { image: leaseImage, os: "darwin" }],
])("a node configured with %s shadows nothing", async (_name, { image, arch, os }) => {
  await using node = await start({
    checkCache,
    runtimeOptions: () => (image === undefined ? {} : { image }),
    hostReport: () => ({ ...report, arch: arch ?? "amd64", os: os ?? "linux" }),
  });
  const grant = await lease(node.service, node.f);
  expect(await check(node.service, grant)).toEqual(passed);
  expect(await check(node.service, grant)).toEqual(passed);
  expect(node.service.snapshot().checkCache).toEqual({ miss: 0, match: 0, mismatch: 0 });
});

// Kills: comparing a host report that uses the runtime's or the kernel's architecture names with
// the image's Go name as if they were different machines, so such a node never shadows anything.
test.each(["x64", "x86_64"])("a host that reports %s agrees with an amd64 image", async (arch) => {
  await using node = await start({ checkCache, hostReport: () => ({ ...report, arch }) });
  await check(node.service, await lease(node.service, node.f));
  expect(node.service.snapshot().checkCache).toEqual({ miss: 1, match: 0, mismatch: 0 });
});

// Kills: accepting the serve mode, which the node must not offer yet, or an unbounded cache.
test.each<[string, unknown]>([
  ["the serve mode", { ...checkCache, mode: "serve" }],
  ["no mode", limits],
  ["zero entries", { ...checkCache, maxEntries: 0 }],
  ["negative bytes", { ...checkCache, maxBytes: -1 }],
  ["fractional entries", { ...checkCache, maxEntries: 1.5 }],
  ["a missing byte limit", { mode: "shadow", maxEntries: 1 }],
  ["an unknown field", { ...checkCache, maxByte: 1 }],
  ["null", null],
])("a check cache with %s is a configuration error", async (_name, value) => {
  using db = temporaryDatabase();
  const deps = { ...configure(db.path).deps };
  Reflect.set(deps, "checkCache", value);
  const failure: unknown = await createNodeService(deps).then(
    async (service) => {
      await service.close();
    },
    (error: unknown) => error,
  );
  expect(failure).toBeInstanceOf(NodeServiceError);
  expect(failure).toMatchObject({
    code: "INVALID_CONFIGURATION",
    message: "Invalid check cache configuration",
  });
});
