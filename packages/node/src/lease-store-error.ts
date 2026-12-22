import { type LeaseStoreErrorCode, NodeServiceError } from "./node-service-error.js";

export type { LeaseStoreErrorCode } from "./node-service-error.js";

export class LeaseStoreError extends NodeServiceError {
  override readonly code: LeaseStoreErrorCode;
  readonly found: number | undefined;
  readonly supported: number;

  constructor(
    code: LeaseStoreErrorCode,
    message: string,
    found: number | undefined,
    supported: number,
  ) {
    super(code, message);
    this.name = "LeaseStoreError";
    this.code = code;
    this.found = found;
    this.supported = supported;
  }
}
