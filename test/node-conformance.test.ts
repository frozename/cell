import type { ConformanceViolation, NodeConformanceHandle } from "@cell/conformance";
import type { ExecTimingsMode } from "@cell/node";

import { runNodeConformance } from "@cell/conformance";
import { createNodeService } from "@cell/node";
import { expect, test } from "bun:test";
import { rm } from "node:fs/promises";
import { join } from "node:path";

import { fakeBackend } from "./e2e/fake-backend.js";
import { tempDirectory } from "./e2e/fixture.js";
import { clientId, controlAdapter, nodeExchange, type Recorder, recorder } from "./e2e/harness.js";
import { createIssuer, directRequest, nodeDependencies } from "./e2e/node.js";

const foreignClient = "e2e-foreign-client";

type Run = {
  readonly violations: readonly ConformanceViolation[];
  readonly own: Recorder;
  readonly foreign: Recorder;
  readonly activeLeases: number;
};

async function conformanceRun(
  execTimings: ExecTimingsMode,
  change: (handle: NodeConformanceHandle) => NodeConformanceHandle = (handle) => handle,
): Promise<Run> {
  const stateDir = await tempDirectory("conformance");
  try {
    const own = recorder();
    const foreign = recorder();
    let activeLeases = -1;
    const violations = await runNodeConformance(async () => {
      const issuer = createIssuer();
      const service = await createNodeService(
        nodeDependencies(
          {
            backend: fakeBackend().backend,
            databasePath: join(stateDir, "node.db"),
            prepare: "none",
            execTimings,
            clients: [foreignClient],
          },
          issuer,
        ),
      );
      const bearer = issuer.issue(clientId);
      return change({
        acquire: { ...directRequest, kind: "check" },
        control: controlAdapter(service.control, bearer, own),
        exchange: nodeExchange(service, clientId, own),
        foreignExchange: nodeExchange(service, foreignClient, foreign),
        close: async () => {
          const listed = await service.control.list({ bearer, input: {} });
          activeLeases = listed.ok
            ? listed.data.filter(({ state }) => state === "active").length
            : -1;
          await service.close();
        },
      });
    });
    return { violations, own, foreign, activeLeases };
  } finally {
    await rm(stateDir, { recursive: true, force: true });
  }
}

// Kills: a node regression in the RC grammar or the stage order, or a suite case the reference node cannot meet.
test("the reference node passes the behavioural suite with its default trailer", async () => {
  const { violations, own, foreign, activeLeases } = await conformanceRun("off");
  expect(violations).toEqual([]);
  expect(own.childS).toBeDefined();
  expect(own.execPhasesS).toBeUndefined();
  expect({ granted: own.granted.size, activeLeases }).toEqual({ granted: 2, activeLeases: 0 });
  expect(foreign.exchanges).toEqual(["hello", "fs"]);
});

// Kills: a suite that only accepts the trailer without the optional phases field.
test("the reference node passes the behavioural suite with phase timings on the wire", async () => {
  const { violations, own } = await conformanceRun("trailer");
  expect(violations).toEqual([]);
  expect(own.execPhasesS).toBeDefined();
});

// Kills: a run against the reference node that ignores which client the data plane authenticated.
test("a handle whose foreign exchange is the lease's own client is reported", async () => {
  const { violations } = await conformanceRun("off", (handle) => ({
    ...handle,
    foreignExchange: handle.exchange,
  }));
  expect(violations.map(({ check }) => check)).toEqual([
    "node.precedence.token-foreign.granted-verb",
    "node.precedence.token-foreign.ungranted-verb",
  ]);
});
