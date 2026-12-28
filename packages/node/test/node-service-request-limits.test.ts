import { expect, test } from "bun:test";

import { createNodeService, type NodeServiceDependencies, NodeServiceError } from "../src/index.js";
import { temporaryDatabase } from "./fixtures.js";
import { configure, exchange, lease } from "./node-service-fixture.js";

const keys = [
  "maxRequestsPerClient",
  "maxRequestsPerLease",
  "headerBudgetPerClientBytes",
  "maxInspections",
  "maxInspectionsPerClient",
] as const;

// Kills: starting a service with a limit that would refuse, or never refuse, every request.
test.each(keys)("an invalid %s is refused as configuration", async (key) => {
  for (const value of [0, -1, 1.5, Number.NaN, Infinity]) {
    using db = temporaryDatabase();
    const failure: unknown = await createNodeService({
      ...configure(db.path).deps,
      [key]: value,
    }).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(NodeServiceError);
    expect(failure).toMatchObject({ code: "INVALID_CONFIGURATION" });
  }
});

// Kills: dropping a configured request limit between the service and its data plane.
test.each([
  ["maxRequestsPerClient", 1],
  ["maxRequestsPerLease", 1],
  ["headerBudgetPerClientBytes", 256 * 1024],
] as const)("the service applies %s", async (key, value) => {
  using db = temporaryDatabase();
  const config = configure(db.path);
  const deps: NodeServiceDependencies = { ...config.deps, [key]: value };
  const service = await createNodeService(deps);
  try {
    const grant = await lease(service, config);
    const header = new TextEncoder().encode(
      `${" ".repeat(100 * 1024)}${JSON.stringify({ verb: "sync-plan", execToken: grant.execToken, args: { manifest: [] } })}\n`,
    );
    const waiting = Promise.withResolvers<undefined>();
    const eof = Promise.withResolvers<undefined>();
    const chunks = [header].values();
    const held = service.handle({
      clientId: "client",
      originalCommand: "sync-plan",
      stdin: new ReadableStream<Uint8Array>(
        {
          async pull(controller): Promise<void> {
            const { value: chunk } = chunks.next();
            if (chunk !== undefined) {
              controller.enqueue(chunk);
              return;
            }
            waiting.resolve(undefined);
            await eof.promise;
            controller.close();
          },
        },
        { highWaterMark: 0 },
      ),
      stdout: (): void => undefined,
      stderr: (): void => undefined,
    });
    await Promise.race([waiting.promise, held]);
    const padding = "x".repeat(key === "headerBudgetPerClientBytes" ? 100 * 1024 : 1);
    const refused = await exchange(service, grant, "sync-plan", { padding });
    eof.resolve(undefined);
    expect(await held).toBe(0);
    expect(refused).toMatchObject({
      sshExit: 69,
      stderr: "@@SANDBOX-ERR unavailable Request capacity unavailable@@\n",
    });
    expect((await exchange(service, grant, "hello")).sshExit).toBe(0);
  } finally {
    await service.close();
  }
});
