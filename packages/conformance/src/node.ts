import type { NodeConformanceFactory } from "./node-types.js";
import type { ConformanceViolation } from "./types.js";

import { checkPrecedence } from "./node-precedence.js";
import { checkRcGrammar } from "./node-rc-grammar.js";

/**
 * Run the behavioural sandbox-v1 cases against one node. Rejects only if the factory or `close`
 * does. The caller bounds the run: an exchange that never settles is not timed out here.
 */
export async function runNodeConformance(
  factory: NodeConformanceFactory,
): Promise<readonly ConformanceViolation[]> {
  const node = await factory();
  try {
    return [...(await checkRcGrammar(node)), ...(await checkPrecedence(node))];
  } finally {
    await node.close();
  }
}
