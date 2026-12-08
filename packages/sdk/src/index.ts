import { CONTRACT_VERSION, type ContractVersion, isContractVersion } from "@cell/contract";

export class ContractMismatchError extends Error {
  override readonly name = "ContractMismatchError";
  readonly expected: ContractVersion;
  readonly received: string;

  constructor(received: string) {
    super(`sandbox contract mismatch: client speaks ${CONTRACT_VERSION}, node reports ${received}`);
    this.expected = CONTRACT_VERSION;
    this.received = received;
  }
}

/** Fails closed when a node reports a contract this client does not speak. */
export function assertContractMatch(reported: string): ContractVersion {
  if (!isContractVersion(reported)) {
    throw new ContractMismatchError(reported);
  }
  return reported;
}
