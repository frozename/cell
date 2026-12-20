import { expect, test } from "bun:test";

import type {
  DataPlaneDependencies,
  DataPlaneExecRequest,
  DataPlaneLease,
  DataPlaneLeaseStore,
  DataPlaneOperation,
  DataPlaneStructuredRequest,
  DataPlaneVerbHandlers,
  HandleDataPlaneInput,
} from "../src/index.js";

import * as node from "../src/index.js";

type PublicSurface = (
  input: HandleDataPlaneInput & {
    deps: DataPlaneDependencies & {
      leaseStore: {
        lookup(id: string): DataPlaneLease | undefined;
        precheck(
          operation: DataPlaneOperation,
          planId: string,
        ): "unavailable" | "reject" | undefined;
        begin(
          operation: DataPlaneOperation,
          check: Parameters<DataPlaneLeaseStore["begin"]>[1],
        ): ReturnType<DataPlaneLeaseStore["begin"]>;
      };
      handlers: DataPlaneVerbHandlers & {
        exec(
          request: DataPlaneExecRequest,
          context: Parameters<DataPlaneVerbHandlers["exec"]>[1],
        ): ReturnType<DataPlaneVerbHandlers["exec"]>;
        structured(
          request: DataPlaneStructuredRequest,
          context: Parameters<DataPlaneVerbHandlers["structured"]>[1],
        ): ReturnType<DataPlaneVerbHandlers["structured"]>;
      };
    };
  },
) => Promise<number>;

// Kills: omitting the transport-agnostic dispatcher from the package entry point.
test("the node root exposes the dispatcher and its adapter types", () => {
  const dispatch: PublicSurface = node.handleDataPlane;
  expect(typeof dispatch).toBe("function");
});
