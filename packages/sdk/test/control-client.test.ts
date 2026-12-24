import type { SandboxOffer } from "@cell/contract";

import { expect, test } from "bun:test";

import { createControlClient } from "../src/index.js";
import { failureOf } from "./concrete-fixtures.js";
import { trpcData, trpcError, withControlServer } from "./control-https.js";

const offer: SandboxOffer = {
  node: "sample-node",
  enabled: false,
  draining: false,
  os: "linux",
  arch: "arm64",
  cpuCount: 8,
  flavours: [],
  pool: { memGiB: 0, usedGiB: 0, cpuQuotaPct: 0, slots: { total: 0, used: 0 } },
  host: { load1: 0, swapPct: 0, swapTrend: "steady", freeDiskGiB: 20, freeInodesPct: 98 },
  guard: { state: "closed", probes: [] },
  kinds: [],
  classes: [],
  toolchains: { bun: [] },
  contract: "v1",
};

const lease = {
  leaseId: "sample-lease",
  node: "sample-node",
  client: "sample-client",
  kind: "check",
  class: "check-m",
  flavour: "linux-container",
  tag: "sample",
  workspaceKey: "sample-workspace",
  limits: { memGiB: 6, cpuPct: 200, pids: 64, timeoutS: 60, outputMaxBytes: 1024 },
  createdAt: 100,
  expiresAt: 1000,
  preemptible: true,
  state: "active",
} as const;

// Kills: sending the offer query as a POST, batching it, or omitting the empty `{}` input.
test("offer is a pinned GET query with an empty JSON input and a validated reply", async () => {
  await withControlServer(
    () => trpcData(offer),
    async (node, seen) => {
      expect(await createControlClient(node).offer()).toEqual(offer);
      expect(seen).toEqual([
        {
          path: "/trpc/sandbox.offer",
          input: "{}",
          method: "GET",
          authorization: "Bearer fixture",
          accept: "application/json",
          lastEventId: null,
        },
      ]);
    },
  );
});

// Kills: applying the strict offer schema before comparing the reported contract version.
test("offer reports a well-formed foreign contract version as ContractMismatch", async () => {
  await withControlServer(
    () => trpcData({ ...offer, contract: "v2", extra: true }),
    async (node) => {
      expect(await failureOf(createControlClient(node).offer())).toMatchObject({
        name: "DeferError",
        reason: "ContractMismatch",
      });
    },
  );
});

// Kills: returning an offer reply without validating it against SandboxOfferSchema.
test("offer rejects a v1 reply that fails the contract schema as transport", async () => {
  await withControlServer(
    () => trpcData({ ...offer, cpuCount: 0 }),
    async (node) => {
      expect(await failureOf(createControlClient(node).offer())).toMatchObject({
        reason: "transport",
      });
    },
  );
});

// Kills: classifying query failures by HTTP status instead of error.data.code.
test.each([
  ["NOT_FOUND", "ContractMismatch"],
  ["FORBIDDEN", "client_error"],
  ["INTERNAL_SERVER_ERROR", "transport"],
])("offer maps tRPC %s to %s", async (code, reason) => {
  await withControlServer(
    () => trpcError(code),
    async (node) => {
      expect(await failureOf(createControlClient(node).offer())).toMatchObject({ reason });
    },
  );
});

// Kills: dropping the list filter from the query input or returning unvalidated leases.
test("list sends its percent-encoded filter and returns the validated leases", async () => {
  await withControlServer(
    () => trpcData([lease]),
    async (node, seen) => {
      const client = createControlClient(node);
      expect(await client.list({ client: "sample-client" })).toEqual([lease]);
      expect(await client.list()).toEqual([lease]);
      expect(seen.map(({ path, input, method }) => [path, input, method])).toEqual([
        ["/trpc/sandbox.list", '{"client":"sample-client"}', "GET"],
        ["/trpc/sandbox.list", "{}", "GET"],
      ]);
    },
  );
});

// Kills: trusting a list reply whose lease breaks the contract schema.
test("list rejects a lease that fails the contract schema as transport", async () => {
  await withControlServer(
    () => trpcData([{ ...lease, preemptible: false }]),
    async (node) => {
      expect(await failureOf(createControlClient(node).list())).toMatchObject({
        reason: "transport",
      });
    },
  );
});

// Kills: sending a list request that fails the contract request schema.
test("list refuses a malformed filter locally without contacting the node", async () => {
  await withControlServer(
    () => trpcData([lease]),
    async (node, seen) => {
      expect(await failureOf(createControlClient(node).list({ client: "" }))).toMatchObject({
        reason: "client_error",
      });
      expect(seen).toEqual([]);
    },
  );
});

// Kills: sending the bearer to a query endpoint whose leaf key does not match the pin.
test("queries never reach a node whose TLS key misses the pin", async () => {
  await withControlServer(
    () => trpcData(offer),
    async (node, seen) => {
      const client = createControlClient({ ...node, spkiPin: "SHA256:" + "A".repeat(43) });
      expect(await failureOf(client.offer())).toMatchObject({ reason: "transport" });
      expect(seen).toEqual([]);
    },
  );
});

// Kills: leaving a query without a deadline when the node stalls the reply.
test("queries are bounded by the control timeout", async () => {
  await withControlServer(
    async () => {
      await Bun.sleep(1000);
      return trpcData(offer);
    },
    async (node) => {
      const client = createControlClient(node, { controlTimeoutMs: 100 });
      expect(await failureOf(client.offer())).toMatchObject({ reason: "transport" });
    },
  );
});
