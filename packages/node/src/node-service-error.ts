export type LeaseStoreErrorCode =
  | "schema-newer-than-build"
  | "schema-version-invalid"
  | "LEASE_STORE_EMPTY"
  | "LEASE_STORE_MISSING"
  | "LEASE_STORE_NO_SCHEMA"
  | "LEASE_STORE_ORPHAN_SIDECAR"
  | "LEASE_STORE_UNVERIFIABLE";

export type NodeServiceErrorCode =
  LeaseStoreErrorCode | "INVALID_CONFIGURATION" | "LEASE_STORE_CORRUPT";

export class NodeServiceError extends TypeError {
  readonly code: NodeServiceErrorCode;

  constructor(code: NodeServiceErrorCode, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "NodeServiceError";
    this.code = code;
  }
}

export function invalidConfiguration(message: string, options?: ErrorOptions): NodeServiceError {
  return new NodeServiceError("INVALID_CONFIGURATION", message, options);
}
