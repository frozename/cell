import type { NodeConformanceFactory } from "./node-types.js";
import type { ConformanceViolation } from "./types.js";

/** Run the behavioural sandbox-v1 cases against one node. */
export async function runNodeConformance(
  factory: NodeConformanceFactory,
): Promise<readonly ConformanceViolation[]> {
  const node = await factory();
  await node.close();
  return [{ check: "node", detail: "no behavioural case has run" }];
}
