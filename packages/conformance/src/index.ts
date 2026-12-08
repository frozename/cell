import { CONTRACT_VERSION, type ContractVersion, isFlavour } from "@cell/contract";
import { assertContractMatch } from "@cell/sdk";

/** The `hello` answer every implementation returns before any other verb. */
export interface HelloAnswer {
  readonly contract: string;
  readonly flavour: string;
}

export interface ConformanceViolation {
  readonly check: string;
  readonly detail: string;
}

/** The contract version this suite verifies. It moves only with the contract. */
export const SUITE_CONTRACT: ContractVersion = CONTRACT_VERSION;

export function checkHello(answer: HelloAnswer): readonly ConformanceViolation[] {
  const violations: ConformanceViolation[] = [];
  try {
    assertContractMatch(answer.contract);
  } catch (error: unknown) {
    violations.push({ check: "hello.contract", detail: String(error) });
  }
  if (!isFlavour(answer.flavour)) {
    violations.push({ check: "hello.flavour", detail: `unknown flavour ${answer.flavour}` });
  }
  return violations;
}
