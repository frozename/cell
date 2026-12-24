import type { Resources, SandboxKind } from "@cell/contract";

import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";

import type { InspectedEntry } from "../workspace/inspection.js";

import { appendFields } from "../prepare/cache-key.js";

/** Identity of everything outside the workspace that the check runs with. */
export interface ActionToolchain {
  readonly bun: string;
  readonly imageDigest: string;
  readonly os: string;
  readonly arch: string;
}

/** The prepared dependency view mounted into the unit beside the synced workspace. */
export interface ActionDependencyView {
  readonly namespace: string;
  /** Lowercase hex sha256 prepare cache key, covering the lockfile, patches and registry. */
  readonly cacheKey: string;
  readonly members: readonly string[];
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
  /** Lowercase hex sha256 of the synced workspace input tree the check reads. */
  readonly inputTreeDigest: string;
  /** The client or tenant the result belongs to. Results are never shared across scopes. */
  readonly scope: string;
  /** The dependency view mounted into the unit, or null when none is mounted. */
  readonly dependencies: ActionDependencyView | null;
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

// A missing view and a present one are tagged apart, so no view can collide with an empty one.
function dependencyFields(view: ActionDependencyView | null): Uint8Array[] {
  if (view === null) return [count(0)];
  const members = view.members.map(text).sort((left, right) => Buffer.compare(left, right));
  return [count(1), text(view.namespace), text(view.cacheKey), count(members.length), ...members];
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
    text(input.scope),
    ...dependencyFields(input.dependencies),
  ];
}

function complete(input: ActionKeyInputs): boolean {
  const { bun, imageDigest, os, arch } = input.toolchain;
  return (
    SHA256_HEX.test(input.inputTreeDigest) &&
    input.scope !== "" &&
    (input.dependencies === null || SHA256_HEX.test(input.dependencies.cacheKey)) &&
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

/** Digest the workspace tree a unit inspection reports. Not yet implemented: never digests. */
export function deriveInputTreeDigest(_inspected: readonly InspectedEntry[]): string | undefined {
  return undefined;
}
