import { checkSchemaRoundTrips, type SchemaExamples } from "@cell/conformance";
import { expect, test } from "bun:test";

const claims = {
  v: 1,
  aud: "cell:sandbox-exec",
  node: "node",
  leaseId: "lease",
  client: "client",
  kind: "check",
  class: "check-m",
  workspaceKey: "workspace",
  verbs: ["hello", "version"],
  exp: 1000,
};
const token = `${btoa(JSON.stringify(claims)).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "")}.${"A".repeat(43)}`;
const examples: SchemaExamples = {
  helloRequest: { verb: "hello", execToken: token, args: {} },
  helloResponse: {
    protocol: 3,
    contract: "v1",
    flavour: "linux-container",
    toolchains: { bun: ["1.4.3"] },
    root: "/",
    verbs: ["hello"],
  },
  offerRequest: {},
  offerResponse: {
    contract: "v1",
    node: "node",
    enabled: true,
    draining: false,
    os: "linux",
    arch: "arm64",
    cpuCount: 1,
    flavours: [],
    pool: { memGiB: 1, usedGiB: 0, cpuQuotaPct: 0, slots: { total: 0, used: 0 } },
    host: { load1: 0, swapPct: 0, swapTrend: "steady", freeDiskGiB: 1, freeInodesPct: 100 },
    guard: { state: "open", probes: [] },
    kinds: [],
    classes: [],
    toolchains: { bun: [] },
  },
  acquireRequest: {
    client: "client",
    kind: "check",
    class: "check-m",
    tag: "",
    ttlS: 900,
    priority: 3,
    preemptible: true,
    requirements: {},
    waitMs: 5000,
  },
  acquireResponse: { ok: false, reason: "PoolExhausted", detail: "busy" },
};

// Kills: rejecting valid schema round trips or failing to detect a changed response.
test("checks hello, offer and acquire round trips", () => {
  expect(checkSchemaRoundTrips({ roundTrip: (_kind, value) => value }, examples)).toEqual([]);
  const violations = checkSchemaRoundTrips(
    {
      roundTrip: (kind, value) =>
        kind === "acquire.response"
          ? { ok: false, reason: "PoolExhausted", detail: "changed" }
          : value,
    },
    examples,
  );
  expect(violations.map(({ check }) => check)).toEqual(["schema.acquire.response"]);
});
