import type { Resources, SandboxKind } from "@cell/contract";

/** Identity of everything outside the workspace that the check runs with. */
export interface ActionToolchain {
  readonly bun: string;
  readonly imageDigest: string;
  readonly os: string;
  readonly arch: string;
}

export interface ActionKeyInputs {
  readonly kind: SandboxKind;
  readonly argv: readonly [string, ...string[]];
  readonly cwd: string;
  /** The complete child environment; the child sees nothing else. */
  readonly env: Readonly<Record<string, string>>;
  /** Base64 stdin as requested, or null for none. */
  readonly stdin: string | null;
  /** The effective limits the child runs under, including the requested deadline and output cap. */
  readonly limits: Readonly<Resources>;
  readonly toolchain: ActionToolchain;
  /** Lowercase hex sha256 of the workspace input tree the check reads. */
  readonly inputTreeDigest: string;
}

/**
 * Derive the v1 action key of a hermetic check, or undefined when an input is missing or malformed.
 * Undefined means the result must not be looked up or recorded.
 */
export function deriveActionKey(_input: ActionKeyInputs): string | undefined {
  return undefined;
}
