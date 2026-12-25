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

/** Not implemented yet: no name is protected. */
export function isProtectedName(_name: string): boolean {
  return false;
}
