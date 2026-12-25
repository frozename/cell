import type { SyncOutResponse, WriteBackRefusal } from "@cell/contract";

import type { ClientFileSystem } from "./client-filesystem.js";
import type { WriteBackRejectionReason } from "./write-back-policy.js";

export type { WriteBackRejectionReason } from "./write-back-policy.js";

export type WriteBackInput = {
  /** Absolute path of the Git binary. */
  readonly git: string;
  /** Absolute root of the client repository's work tree. */
  readonly root: string;
  readonly leaseId: string;
  /** The reply line, already parsed with `SyncOutResponseSchema`. */
  readonly response: SyncOutResponse;
  /** Every byte that followed the reply line. */
  readonly body: Uint8Array;
  /** Its `withPrivateFile` is called with the repository's absolute Git directory as the root. */
  readonly fs: ClientFileSystem;
};

export type WriteBackResult =
  | { readonly outcome: "applied"; readonly ref: string; readonly head: string }
  | { readonly outcome: "none" }
  /** The node refused the write-back. */
  | { readonly outcome: "refused"; readonly refused: readonly WriteBackRefusal[] }
  /** This client refused the node's reply. No ref was created. */
  | { readonly outcome: "rejected"; readonly reason: WriteBackRejectionReason };

/** Not implemented yet: every reply is rejected. */
export function applyWriteBack(_input: WriteBackInput): Promise<WriteBackResult> {
  return Promise.resolve({ outcome: "rejected", reason: "unsupported-format" });
}
