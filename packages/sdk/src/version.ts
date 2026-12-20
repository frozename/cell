import { CONTRACT_VERSION, type ContractVersion, isContractVersion } from "@cell/contract";

/** "version" is a contract version mismatch; "shape" is a data-plane protocol number mismatch. */
export type ContractMismatchKind = "version" | "shape";

export class ContractMismatchError extends Error {
  override readonly name = "ContractMismatchError";
  readonly expected: ContractVersion | number;
  readonly received: string | number;
  readonly kind: ContractMismatchKind;

  constructor(received: string | number, expected: ContractVersion | number = CONTRACT_VERSION) {
    super(
      `sandbox contract mismatch: client speaks ${String(expected)}, node reports ${String(received)}`,
    );
    this.expected = expected;
    this.received = received;
    this.kind = typeof expected === "number" ? "shape" : "version";
  }
}

/** Fails closed when a node reports a contract this client does not speak. */
export function assertContractMatch(reported: string): ContractVersion {
  if (!isContractVersion(reported)) {
    throw new ContractMismatchError(reported);
  }
  return reported;
}
