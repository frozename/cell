export type LeaseStoreErrorCode =
  | "schema-newer-than-build"
  | "schema-version-invalid"
  | "LEASE_STORE_EMPTY"
  | "LEASE_STORE_MISSING"
  | "LEASE_STORE_NO_SCHEMA"
  | "LEASE_STORE_ORPHAN_SIDECAR"
  | "LEASE_STORE_UNVERIFIABLE";

export class LeaseStoreError extends Error {
  readonly code: LeaseStoreErrorCode;
  readonly found: number | undefined;
  readonly supported: number;

  constructor(
    code: LeaseStoreErrorCode,
    message: string,
    found: number | undefined,
    supported: number,
  ) {
    super(message);
    this.name = "LeaseStoreError";
    this.code = code;
    this.found = found;
    this.supported = supported;
  }
}
