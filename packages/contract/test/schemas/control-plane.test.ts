import * as contract from "@cell/contract";
import { expect, test } from "bun:test";

import { encodeToken, execClaims, execToken } from "./exec-token-fixture.js";

const limits = { memGiB: 1, cpuPct: 200, pids: 16, timeoutS: 60, outputMaxBytes: 256 };
const { leaseId, node, client } = execClaims;
const ssh = {
  host: "example.invalid",
  port: 22,
  user: "sandbox",
  hostKeyFingerprint: "SHA256:" + "A".repeat(43),
};
const grant = {
  ok: true,
  leaseId,
  node,
  expiresAt: 1000,
  execToken,
  kind: "check",
  class: "check-m",
  flavour: "linux-container",
  ssh,
  workspaceKey: "workspace",
  limits,
};
const lease = {
  leaseId,
  node,
  client,
  kind: "check",
  class: "check-m",
  flavour: "linux-container",
  tag: "project check",
  workspaceKey: "workspace",
  limits,
  createdAt: 100,
  expiresAt: 1000,
  preemptible: true,
  state: "active",
};
const acquire = {
  client,
  kind: "check",
  class: "check-m",
  tag: "project check",
  ttlS: 900,
  priority: 3,
  preemptible: true,
  requirements: { os: "linux", bun: "1.4.3", repoKey: "project-a" },
  waitMs: 30000,
};
const commonEvent = { id: "event-a", at: 100, node: "node", client: "client" };
const sandboxClass = {
  id: "check-m",
  kind: "check",
  flavours: ["linux-container"],
  maxTtlS: 900,
  limits,
  network: { runtime: "none", prepare: "none" },
};
const offer = {
  contract: "v1",
  node: "node",
  enabled: true,
  draining: false,
  os: "linux",
  arch: "arm64",
  cpuCount: 8,
  flavours: ["linux-container"],
  pool: { memGiB: 8.5, usedGiB: 0, cpuQuotaPct: 0, slots: { total: 2, used: 1 } },
  host: { load1: 0.5, swapPct: 0, swapTrend: "steady", freeDiskGiB: 10.5, freeInodesPct: 100 },
  guard: { state: "open", probes: [{ workload: "probe-a", value: 0.5, ok: true }] },
  kinds: ["check"],
  classes: [sandboxClass],
  toolchains: { bun: ["1.4.3"] },
};

// Kills: treating SSH arguments as general identifiers, requiring only expiry equality, or dropping response-token bindings.
test("acquire checks the capped token and validates the SSH target", () => {
  for (const host of ["example.invalid", "x", "[2001:db8::1]", "[::ffff:192.0.2.1]"]) {
    expect(
      contract.AcquireResponseSchema.safeParse({ ...grant, expiresAt: 1200, ssh: { ...ssh, host } })
        .success,
    ).toBe(true);
  }
  for (const host of [
    "-flag",
    "label-.invalid",
    "a..invalid",
    "wrong host",
    "2001:db8::1",
    "[::1%zone]",
    "[not:ip]",
    "a".repeat(64) + ".invalid",
    "a\n",
  ]) {
    expect(
      contract.AcquireResponseSchema.safeParse({ ...grant, ssh: { ...ssh, host } }).success,
    ).toBe(false);
  }
  for (const user of ["-flag", "name@target", "name with space", "a".repeat(129)]) {
    expect(
      contract.AcquireResponseSchema.safeParse({ ...grant, ssh: { ...ssh, user } }).success,
    ).toBe(false);
  }
});

// Kills: omitting acquire content scanning, dropping bounded display grammar, or treating a refusal detail like a tag.
test("acquire and lease display fields enforce their distinct policies", () => {
  const hit = "ghr_" + "a".repeat(20);
  for (const tag of ["x".repeat(257), "tag@@", "tag\n", "café"]) {
    expect(contract.AcquireRequestSchema.safeParse({ ...acquire, tag }).success).toBe(false);
    expect(contract.LeaseSchema.safeParse({ ...lease, tag }).success).toBe(false);
  }
  for (const fields of [{ tag: hit }, { requirements: { repoKey: hit } }]) {
    expect(contract.AcquireRequestSchema.safeParse({ ...acquire, ...fields }).success).toBe(false);
  }
  const refusal = { ok: false, reason: "Draining" };
  for (const detail of ["", "x".repeat(256), "not ready: testhost-run: example"]) {
    expect(contract.AcquireResponseSchema.safeParse({ ...refusal, detail }).success).toBe(true);
  }
  for (const detail of [
    "x".repeat(257),
    "bad@@",
    "bad\n",
    "café",
    "llamactl sandbox: text",
    "sandbox-exec: text",
    "testhost-run: text",
    "testhost-exec: text",
  ]) {
    expect(contract.AcquireResponseSchema.safeParse({ ...refusal, detail }).success).toBe(false);
  }
});

// Kills: dropping the expiry, lease, node, kind, class or workspace comparison from acquire.
test.each([
  ["exp", 999],
  ["leaseId", "lease-b"],
  ["node", "node-b"],
  ["kind", "terminal"],
  ["class", "check-l"],
  ["workspaceKey", "workspace-b"],
] as const)("acquire rejects a token with a mismatched %s claim", (claim, value) => {
  const token = encodeToken(JSON.stringify({ ...execClaims, [claim]: value }));
  expect(contract.ExecTokenSchema.safeParse(token).success).toBe(true);
  expect(contract.AcquireResponseSchema.safeParse({ ...grant, execToken: token }).success).toBe(
    false,
  );
});

// Kills: validating the renew token without comparing its expiry to the response.
test("renew rejects a token with a mismatched expiry", () => {
  const token = encodeToken(JSON.stringify({ ...execClaims, exp: 999 }));
  expect(contract.ExecTokenSchema.safeParse(token).success).toBe(true);
  expect(
    contract.RenewResponseSchema.safeParse({ ok: true, expiresAt: 1000, execToken: token }).success,
  ).toBe(false);
});

// Kills: requiring a nonempty tag in either an acquire request or a lease record.
test("acquire requests and lease records accept an empty tag", () => {
  expect(contract.AcquireRequestSchema.safeParse({ ...acquire, tag: "" }).success).toBe(true);
  expect(contract.LeaseSchema.safeParse({ ...lease, tag: "" }).success).toBe(true);
});

const grantedKinds = [
  ["check", ["linux-container", "darwin-native"], true],
  ["build", ["linux-container", "darwin-native"], true],
  ["terminal", ["linux-container", "linux-guest"], false],
  ["scratch", ["linux-container"], true],
] as const;

// Kills: dropping a granted flavour or accepting a kind-incompatible flavour in an acquire success or lease.
test.each(grantedKinds)("%s grants use only the kind's flavours", (kind, allowed, preemptible) => {
  const classId = `${kind}-m`;
  const token = encodeToken(JSON.stringify({ ...execClaims, kind, class: classId }));
  for (const flavour of ["linux-container", "darwin-native", "linux-guest", "darwin-vm"]) {
    const fields = { kind, class: classId, flavour };
    const expected = allowed.some((entry) => entry === flavour);
    expect(
      contract.AcquireResponseSchema.safeParse({ ...grant, ...fields, execToken: token }).success,
    ).toBe(expected);
    expect(contract.LeaseSchema.safeParse({ ...lease, ...fields, preemptible }).success).toBe(
      expected,
    );
  }
});

// Kills: ignoring or inverting the lease's per-kind preemptibility mapping.
test.each(grantedKinds)(
  "%s leases enforce the kind's preemptibility",
  (kind, flavours, preemptible) => {
    const value = { ...lease, kind, class: `${kind}-m`, flavour: flavours[0], preemptible };
    expect(contract.LeaseSchema.safeParse(value).success).toBe(true);
    expect(contract.LeaseSchema.safeParse({ ...value, preemptible: !preemptible }).success).toBe(
      false,
    );
  },
);

// Kills: accepting a reserved kind in acquire successes or lease records when its flavour fits.
test("v1 grants and lease records reject every reserved kind", () => {
  for (const [kind, flavour] of [
    ["agent", "linux-guest"],
    ["eval", "linux-container"],
    ["service", "linux-container"],
    ["macos-ui", "darwin-vm"],
  ] as const) {
    const fields = { kind, class: `${kind}-m`, flavour };
    expect(contract.AcquireResponseSchema.safeParse({ ...grant, ...fields }).success).toBe(false);
    for (const preemptible of [false, true]) {
      expect(contract.LeaseSchema.safeParse({ ...lease, ...fields, preemptible }).success).toBe(
        false,
      );
    }
  }
});

const cases = [
  [
    "SandboxOfferSchema",
    offer,
    [
      { ...offer, contract: undefined },
      { ...offer, extra: true },
      { ...offer, contract: "v2" },
      { ...offer, os: "win32" },
      { ...offer, host: { ...offer.host, freeInodesPct: 101 } },
      { ...offer, host: { ...offer.host, thermal: "ambient" } },
      { ...offer, guard: { ...offer.guard, probes: [{ workload: "probe", value: -1, ok: true }] } },
      { ...offer, pool: { ...offer.pool, slots: { total: 1, used: 2 } } },
      { ...offer, pool: { ...offer.pool, cpuQuotaPct: 0.5 } },
      { ...offer, cpuCount: 0 },
      { ...offer, kinds: ["check", "check"] },
      { ...offer, kinds: ["build"] },
      { ...offer, flavours: ["linux-container", "linux-container"] },
      { ...offer, flavours: [] },
      { ...offer, classes: [sandboxClass, sandboxClass] },
      {
        ...offer,
        kinds: ["agent"],
        classes: [
          { ...sandboxClass, kind: "agent", network: { runtime: "brokered", prepare: "none" } },
        ],
      },
    ],
  ],
  [
    "AcquireRequestSchema",
    acquire,
    [
      { ...acquire, requirements: undefined },
      { ...acquire, node: "node" },
      { ...acquire, kind: "test" },
      { ...acquire, priority: 4 },
      { ...acquire, flavour: "linux" },
      { ...acquire, waitMs: 30001 },
      { ...acquire, waitMs: -1 },
      { ...acquire, ttlS: 0 },
      { ...acquire, tag: 1 },
      { ...acquire, requirements: { os: "linux", extra: true } },
      { ...acquire, requirements: { bun: "^1.4.3" } },
      { ...acquire, requirements: { repoKey: "" } },
    ],
  ],
  ["AcquireRequestSchema", { ...acquire, kind: "agent", waitMs: 0, requirements: {} }, []],
  [
    "AcquireResponseSchema",
    grant,
    [
      { ...grant, execToken: undefined },
      { ...grant, reason: "DiskLow" },
      { ...grant, ok: 1 },
      { ...grant, flavour: "linux" },
      { ...grant, leaseId: "" },
      { ...grant, execToken: execToken.slice(0, -1) },
      { ...grant, execToken: execToken + "=" },
      { ...grant, ssh: { ...ssh, hostKeyFingerprint: ssh.hostKeyFingerprint + "=" } },
      { ...grant, ssh: { ...ssh, port: 65536 } },
      { ...grant, ssh: { ...ssh, extra: "x" } },
    ],
  ],
  [
    "AcquireResponseSchema",
    { ok: false, reason: "DiskLow", detail: "Disk space is low", retryAfterMs: 0 },
    [
      { ok: false, reason: "DiskLow" },
      { ok: false, reason: "DiskLow", detail: "low", leaseId },
      { ok: false, reason: "ContractMismatch", detail: "mismatch" },
      { ok: false, reason: "DiskLow", detail: "low", retryAfterMs: -1 },
      { ok: false, reason: "DiskLow", detail: 1 },
    ],
  ],
  [
    "LeaseOutcomeSchema",
    { rc: 1, stage: "sync-plan", secs: 0.5 },
    [{ secs: null }, { stage: "acquire" }, { phase: "exec" }, { rc: 0.5 }, { secs: -1 }],
  ],
  [
    "LeaseSchema",
    lease,
    [
      { ...lease, expiresAt: undefined },
      { ...lease, execToken },
      { ...lease, state: "draining" },
    ],
  ],
  [
    "SandboxEventSchema",
    { ...commonEvent, type: "refuse", reason: "Draining" },
    [
      { ...commonEvent, type: "refuse" },
      { ...commonEvent, type: "refuse", reason: "Draining", leaseId },
      { ...commonEvent, type: "refuse", reason: "ContractMismatch" },
      { ...commonEvent, type: "drain" },
    ],
  ],
  [
    "SandboxEventSchema",
    { ...commonEvent, type: "acquire", leaseId, expiresAt: 1000 },
    [{ ...commonEvent, type: "acquire", leaseId }],
  ],
  ["SandboxEventSchema", { ...commonEvent, type: "renew", leaseId, expiresAt: 1000 }, []],
  ...(["release", "expire", "reap", "preempt", "oom"] as const).map(
    (type) =>
      [
        "SandboxEventSchema",
        { ...commonEvent, type, leaseId },
        [
          { ...commonEvent, type },
          { ...commonEvent, type, leaseId, expiresAt: 1000 },
        ],
      ] as const,
  ),
  ["OfferRequestSchema", {}, [{ node: "node" }, null]],
  [
    "RenewRequestSchema",
    { leaseId, ttlS: 10 },
    [{ leaseId }, { leaseId, ttlS: 0 }, { leaseId, ttlS: 1, tag: "x" }],
  ],
  [
    "RenewResponseSchema",
    { ok: true, expiresAt: 1000, execToken },
    [
      { ok: true, expiresAt: 1000 },
      { ok: true, expiresAt: 1000, execToken, reason: "Unknown" },
    ],
  ],
  [
    "RenewResponseSchema",
    { ok: false, reason: "Unknown" },
    [{ ok: false }, { ok: false, reason: "Draining" }, { ok: false, reason: "Expired", execToken }],
  ],
  [
    "ReleaseRequestSchema",
    { leaseId, outcome: {} },
    [{}, { leaseId, outcome: { stage: "release" } }, { leaseId, client: "client" }],
  ],
  [
    "ReleaseResponseSchema",
    { released: true },
    [{}, { released: false }, { released: true, leaseId }],
  ],
  ["ListRequestSchema", { client: "client" }, [null, { client: null }, { node: "node" }]],
  ["ListResponseSchema", [lease], [[{ ...lease, state: "done" }], [{ ...lease, execToken }], [{}]]],
  [
    "EventsRequestSchema",
    { lastEventId: "cursor-a" },
    [null, { sinceId: "cursor-a" }, { lastEventId: "" }],
  ],
  [
    "DrainRequestSchema",
    { draining: true },
    [{}, { draining: "true" }, { draining: true, force: true }],
  ],
  [
    "DrainResponseSchema",
    { draining: false },
    [{}, { draining: 0 }, { draining: true, node: "node" }],
  ],
] as const;

// Kills: dropping control-plane strictness, weakening published field and cross-field bounds, or mixing variant/operation payloads.
test.each(cases)("%s accepts only its documented control-plane shape", (name, valid, invalid) => {
  const schema = contract[name];
  const parsed: unknown = schema.safeParse(valid);
  expect(parsed).toEqual({ success: true, data: valid });
  for (const value of invalid) {
    expect(schema.safeParse(value).success).toBe(false);
  }
});

// Kills: dropping any allowed nested enum value from the control plane.
test("control-plane enums accept every documented value", () => {
  for (const os of ["linux", "darwin"] as const) {
    const value =
      os === "darwin"
        ? {
            ...offer,
            flavours: ["darwin-native"],
            classes: [{ ...sandboxClass, flavours: ["darwin-native"] }],
          }
        : offer;
    expect(contract.SandboxOfferSchema.safeParse({ ...value, os }).success).toBe(true);
  }
  for (const swapTrend of ["falling", "steady", "rising"]) {
    const value = { ...offer, host: { ...offer.host, swapTrend } };
    expect(contract.SandboxOfferSchema.safeParse(value).success).toBe(true);
  }
  for (const thermal of ["nominal", "fair", "serious", "critical"]) {
    const value = { ...offer, host: { ...offer.host, thermal } };
    expect(contract.SandboxOfferSchema.safeParse(value).success).toBe(true);
  }
  for (const state of ["open", "throttled", "closed"]) {
    const value = { ...offer, guard: { ...offer.guard, state } };
    expect(contract.SandboxOfferSchema.safeParse(value).success).toBe(true);
  }
  for (const state of ["active", "released", "expired", "preempted"]) {
    expect(contract.LeaseSchema.safeParse({ ...lease, state }).success).toBe(true);
  }
  for (const priority of [0, 1, 2, 3]) {
    expect(contract.AcquireRequestSchema.safeParse({ ...acquire, priority }).success).toBe(true);
  }
  for (const reason of ["Expired", "Unknown"]) {
    expect(contract.RenewResponseSchema.safeParse({ ok: false, reason }).success).toBe(true);
  }
});

// Kills: offering a flavour on a host OS it does not run on, or dropping a flavour from the host-OS table.
test("an offer's os must be the host OS of every offered flavour", () => {
  const darwinNative = { ...sandboxClass, flavours: ["darwin-native"] };
  const linuxGuest = {
    ...sandboxClass,
    id: "term-s",
    kind: "terminal",
    flavours: ["linux-guest"],
    maxTtlS: 120,
  };
  for (const value of [
    { ...offer, os: "darwin" },
    { ...offer, flavours: ["darwin-native"], classes: [darwinNative] },
    { ...offer, flavours: ["linux-guest"], kinds: ["terminal"], classes: [linuxGuest] },
  ]) {
    expect(contract.SandboxOfferSchema.safeParse(value).success).toBe(false);
  }
  expect(
    contract.SandboxOfferSchema.safeParse({
      ...offer,
      os: "darwin",
      flavours: ["darwin-native"],
      classes: [darwinNative],
    }).success,
  ).toBe(true);
});

// Kills: mapping a flavour to the wrong host OS or omitting a contract flavour from the host table.
test("every flavour has its host OS", () => {
  expect(Object.keys(contract.FLAVOUR_HOST_OS).sort()).toEqual([...contract.FLAVOURS].sort());
  expect(contract.FLAVOUR_HOST_OS).toEqual({
    "linux-container": "linux",
    "darwin-native": "darwin",
    "linux-guest": "darwin",
    "darwin-vm": "darwin",
  });
});

// Kills: dropping a procedure, publishing an extra procedure, or wiring renewal to lease release.
test("the control procedure map preserves request, response and subscription names", () => {
  const value = {
    "sandbox.offer": { request: {}, response: offer },
    "sandbox.acquire": { request: acquire, response: grant },
    "sandbox.renew": {
      request: { leaseId, ttlS: 900 },
      response: { ok: true, expiresAt: 1000, execToken },
    },
    "sandbox.release": { request: { leaseId }, response: { released: true } },
    "sandbox.list": { request: {}, response: [lease] },
    "sandbox.events": {
      request: {},
      event: { ...commonEvent, type: "acquire", leaseId, expiresAt: 1000 },
    },
    "sandbox.drain": { request: { draining: true }, response: { draining: true } },
  };
  const schema = contract.ControlProceduresSchema;
  const parsed: unknown = schema.parse(value);
  expect(parsed).toEqual(value);
  for (const invalid of [
    { ...value, "sandbox.renew": undefined },
    { ...value, "sandbox.renew": value["sandbox.release"] },
    { ...value, "sandbox.extend": value["sandbox.renew"] },
    { ...value, "sandbox.events": { request: {}, response: value["sandbox.events"].event } },
  ]) {
    expect(schema.safeParse(invalid).success).toBe(false);
  }
});
