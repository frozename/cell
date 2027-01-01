/** Maximum bytes in a sync or import/export body and its expanded file contents. */
export const MAX_TRANSFER_BYTES = 512 * 1024 * 1024;

// §10.1 export defaults: maxBytes is the transfer cap above and maxFiles is 1024. A declaration
// may lower either bound but never raise it. They live here, beside the cap, so the untrusted tar
// reader can take them without importing the schemas, which import the untrusted entry point.
export const EXPORT_MAX_BYTES = MAX_TRANSFER_BYTES;
export const EXPORT_MAX_FILES = 1024;
