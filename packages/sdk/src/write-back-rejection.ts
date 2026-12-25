export type WriteBackRejectionReason =
  | "body-length"
  | "unsupported-format"
  | "lease-id"
  | "bundle-header"
  | "bundle-prerequisite"
  | "bundle-ref"
  | "base-missing"
  | "not-descendant"
  | "integrity"
  | "oversized"
  | "denied-path"
  | "unsafe-entry"
  | "secret-content"
  | "ref-exists";

export class WriteBackRejection extends Error {
  readonly reason: WriteBackRejectionReason;

  constructor(reason: WriteBackRejectionReason) {
    super("Write-back rejected: " + reason);
    this.reason = reason;
  }
}

export function reject(reason: WriteBackRejectionReason): never {
  throw new WriteBackRejection(reason);
}
