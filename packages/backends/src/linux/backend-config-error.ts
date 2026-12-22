export type BackendConfigErrorCode =
  "INVALID_OPTION" | "HELPER_DISPATCH_MISSING" | "HELPER_ENTRY_MISMATCH" | "HELPER_ENTRY_REQUIRED";

export class BackendConfigError extends Error {
  readonly code: BackendConfigErrorCode;

  constructor(code: BackendConfigErrorCode, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "BackendConfigError";
    this.code = code;
  }
}
