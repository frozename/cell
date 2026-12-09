import { CONTRACT_VERSION, type ContractVersion } from "@cell/contract";
import { parseHello } from "@cell/sdk";

import type { ConformanceViolation } from "./types.js";

export * from "./exit.js";
export const SUITE_CONTRACT: ContractVersion = CONTRACT_VERSION;

export function checkHello(answer: unknown): readonly ConformanceViolation[] {
  try {
    parseHello(JSON.stringify(answer));
    return [];
  } catch (error: unknown) {
    return [{ check: "hello", detail: String(error) }];
  }
}

export * from "./schemas.js";
export type { ConformanceViolation } from "./types.js";
