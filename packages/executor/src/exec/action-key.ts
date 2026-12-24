import type { Resources, SandboxKind } from "@cell/contract";

import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";

import { appendFields } from "../prepare/cache-key.js";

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

const SHA256_HEX = /^[0-9a-f]{64}$/;

function text(value: string): Uint8Array {
  return Buffer.from(value, "utf8");
}

function count(length: number): Uint8Array {
  const bytes = Buffer.alloc(8);
  bytes.writeBigUInt64BE(BigInt(length));
  return bytes;
}

function byName<T>(left: readonly [string, T], right: readonly [string, T]): number {
  return Buffer.compare(text(left[0]), text(right[0]));
}

// Each list is preceded by its length so that adjacent lists cannot trade elements.
function fields(input: ActionKeyInputs): Uint8Array[] {
  const env = Object.entries(input.env).sort(byName);
  const limits = Object.entries(input.limits)
    .filter((entry): entry is [string, number] => typeof entry[1] === "number")
    .sort(byName);
  const { bun, imageDigest, os, arch } = input.toolchain;
  return [
    text(input.kind),
    count(input.argv.length),
    ...input.argv.map(text),
    text(input.cwd),
    count(env.length),
    ...env.flatMap(([name, value]) => [text(name), text(value)]),
    input.stdin === null ? count(0) : count(1),
    text(input.stdin ?? ""),
    count(limits.length),
    ...limits.flatMap(([name, value]) => [text(name), text(String(value))]),
    ...[bun, imageDigest, os, arch].map(text),
    text(input.inputTreeDigest),
  ];
}

function complete(input: ActionKeyInputs): boolean {
  const { bun, imageDigest, os, arch } = input.toolchain;
  return (
    SHA256_HEX.test(input.inputTreeDigest) &&
    [bun, imageDigest, os, arch].every((value) => value !== "") &&
    Object.values(input.limits).every((value) => value === undefined || Number.isFinite(value))
  );
}

/**
 * Derive the v1 action key of a hermetic check, or undefined when an input is missing or malformed.
 * Undefined means the result must not be looked up or recorded.
 */
export function deriveActionKey(input: ActionKeyInputs): string | undefined {
  if (!complete(input)) return undefined;
  const hash = createHash("sha256").update("cell.exec.actionKey.v1\0");
  appendFields(hash, fields(input));
  return hash.digest("hex");
}
