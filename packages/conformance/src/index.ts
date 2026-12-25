import { CONTRACT_VERSION, type ContractVersion } from "@cell/contract";
import { parseHello } from "@cell/sdk";

import type { ConformanceViolation } from "./types.js";

export * from "./exit.js";
export const SUITE_CONTRACT: ContractVersion = CONTRACT_VERSION;

export function checkHello(answer: string): readonly ConformanceViolation[] {
  try {
    parseHello(answer);
    return [];
  } catch (error: unknown) {
    return [{ check: "hello", detail: String(error) }];
  }
}

export type { NodeConformanceFactory, NodeConformanceHandle } from "./node-types.js";
export * from "./node.js";
export * from "./schemas.js";
export type { ConformanceViolation } from "./types.js";
