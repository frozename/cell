import { ControlProceduresSchema } from "@cell/contract";

import type { RunClientDependencies } from "./client-api.js";
import type { ClientNode, TransportTiming } from "./client-dependencies.js";

import {
  checked,
  classified,
  pinnedFetch,
  procedureUrl,
  responseData,
} from "./client-control-http.js";

type Procedures = typeof ControlProceduresSchema.shape;
type Mutation = "sandbox.acquire" | "sandbox.renew" | "sandbox.release";
type Control = RunClientDependencies["control"];

async function call<T>(
  node: ClientNode,
  procedure: Mutation,
  request: unknown,
  response: { parse(input: unknown): T },
  timeoutMs: number,
): Promise<T> {
  return await classified(async () => {
    const reply = await pinnedFetch(node, procedureUrl(node.endpoint, procedure), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(request),
      signal: AbortSignal.timeout(timeoutMs),
    });
    return response.parse(await responseData(reply));
  });
}

export function createControl(
  node: ClientNode,
  {
    controlTimeoutMs,
    acquireSlackMs,
  }: Pick<TransportTiming, "controlTimeoutMs" | "acquireSlackMs">,
): RunClientDependencies["control"] {
  const schemas: Procedures = ControlProceduresSchema.shape;
  return {
    async acquire(request): ReturnType<Control["acquire"]> {
      const { request: input, response } = schemas["sandbox.acquire"].shape;
      checked(input, request);
      return await call(
        node,
        "sandbox.acquire",
        request,
        response,
        request.waitMs + acquireSlackMs,
      );
    },
    async renew(request): ReturnType<Control["renew"]> {
      const { request: input, response } = schemas["sandbox.renew"].shape;
      checked(input, request);
      return await call(node, "sandbox.renew", request, response, controlTimeoutMs);
    },
    async release(request): ReturnType<Control["release"]> {
      const { request: input, response } = schemas["sandbox.release"].shape;
      checked(input, request);
      await call(node, "sandbox.release", request, response, controlTimeoutMs);
    },
  };
}
