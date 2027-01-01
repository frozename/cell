import {
  GcRequestSchema,
  type GitInRequest,
  GitInRequestSchema,
  HelloRequestSchema,
  MAX_TRANSFER_BYTES,
  parseExecWireArgs,
  parseSyncApplyWireArgs,
  parseSyncPlanWireArgs,
  PrepareRequestSchema,
  type ProbeRequest,
  ProbeRequestSchema,
  type RequestHeader,
  type SignalRequest,
  SignalRequestSchema,
} from "@cell/contract";
import {
  type ArchiveReader,
  SyncCapacity,
  SyncLeaseInvalid,
  SyncQuota,
  SyncReject,
  TarArchiveReader,
} from "@cell/executor";

import type { DataPlaneExecRequest, DataPlaneLease, DataPlaneStructuredRequest } from "./types.js";

import { ReadDeadlineExceeded, type RequestLine, type RequestPipe } from "./wire.js";

type SyncApply = Extract<DataPlaneStructuredRequest, { verb: "sync-apply" }>;
export type ParsedArgs =
  | { verb: "hello" | "version" | "gc" }
  | { verb: "probe"; args: ProbeRequest["args"] }
  | { verb: "signal"; args: SignalRequest["args"] }
  | { verb: "sync-plan"; args: { manifest: unknown[] } }
  | Extract<DataPlaneStructuredRequest, { verb: "prepare" }>
  | DataPlaneExecRequest
  | { verb: "sync-apply"; args: SyncApply["args"]; archive: ArchiveReader | undefined }
  | { verb: "git-in"; args: GitInRequest["args"]; body: Uint8Array | undefined };

type Failure = "reject" | "quota";
const maxInlineBytes = 1024 * 1024;
const base64Alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

function inlineLength(value: string): number | undefined {
  const padding = value.endsWith("==") ? 2 : Number(value.endsWith("="));
  if (value.length % 4 !== 0 || /[^A-Za-z0-9+/]/.test(value.slice(0, value.length - padding)))
    return undefined;
  if (padding !== 0) {
    const last = base64Alphabet.indexOf(value.at(-padding - 1) ?? "");
    if (last % (padding === 2 ? 16 : 4) !== 0) return undefined;
  }
  return (value.length / 4) * 3 - padding;
}

function execArgs(
  verb: "exec" | "run",
  input: unknown,
  lease: DataPlaneLease,
): DataPlaneExecRequest | Failure {
  const parsed = parseExecWireArgs(input);
  if (parsed === undefined) return "reject";
  const { stdin, ...args } = parsed;
  const bytes = stdin === null ? 0 : inlineLength(stdin);
  if (bytes === undefined) return "reject";
  if (
    bytes > maxInlineBytes ||
    args.timeoutS > lease.limits.timeoutS ||
    args.outputMaxBytes > lease.limits.outputMaxBytes
  ) {
    return "quota";
  }
  return {
    verb,
    args: { ...args, stdin: stdin === null ? null : Uint8Array.from(Buffer.from(stdin, "base64")) },
  };
}

function transferLimit(lease: DataPlaneLease): number {
  return Math.min(MAX_TRANSFER_BYTES, lease.transferMaxBytes ?? MAX_TRANSFER_BYTES);
}

export function exceedsCurrentLimits(args: ParsedArgs, lease: DataPlaneLease): boolean {
  switch (args.verb) {
    case "exec":
    case "run":
      return (
        args.args.timeoutS > lease.limits.timeoutS ||
        args.args.outputMaxBytes > lease.limits.outputMaxBytes
      );
    case "sync-plan":
      return manifestBytes(args.args.manifest) > transferLimit(lease);
    case "sync-apply":
    case "git-in":
      return args.args.bytes > transferLimit(lease);
    case "gc":
    case "hello":
    case "version":
    case "prepare":
    case "probe":
    case "signal":
      return false;
  }
}

function manifestBytes(entries: readonly unknown[]): number {
  let total = 0;
  for (const entry of entries) {
    if (
      typeof entry === "object" &&
      entry !== null &&
      "type" in entry &&
      entry.type === "file" &&
      "size" in entry &&
      typeof entry.size === "number" &&
      Number.isSafeInteger(entry.size) &&
      entry.size >= 0
    ) {
      total += entry.size;
    }
  }
  return total;
}

function syncArgs(
  verb: "sync-plan" | "sync-apply",
  args: unknown,
  lease: DataPlaneLease,
): ParsedArgs | Failure {
  if (verb === "sync-plan") {
    const parsed = parseSyncPlanWireArgs(args);
    if (parsed === undefined) return "reject";
    return manifestBytes(parsed.manifest) > transferLimit(lease) ? "quota" : { verb, args: parsed };
  }
  const parsed = parseSyncApplyWireArgs(args);
  if (parsed === undefined) return "reject";
  return parsed.bytes > transferLimit(lease) ? "quota" : { verb, args: parsed, archive: undefined };
}

function gitInArgs(args: unknown, lease: DataPlaneLease): ParsedArgs | Failure {
  const parsed = GitInRequestSchema.shape.args.safeParse(args);
  if (!parsed.success) return "reject";
  return parsed.data.bytes > transferLimit(lease)
    ? "quota"
    : { verb: "git-in", args: parsed.data, body: undefined };
}

function parse(header: RequestHeader, lease: DataPlaneLease): ParsedArgs | Failure {
  const { verb, args } = header;
  switch (verb) {
    case "hello":
    case "version":
    case "gc":
      return (verb === "gc" ? GcRequestSchema : HelloRequestSchema).shape.args.safeParse(args)
        .success
        ? { verb }
        : "reject";
    case "probe": {
      const parsed = ProbeRequestSchema.shape.args.safeParse(args);
      return parsed.success ? { verb, args: parsed.data } : "reject";
    }
    case "sync-plan":
    case "sync-apply":
      return syncArgs(verb, args, lease);
    case "prepare": {
      const parsed = PrepareRequestSchema.shape.args.safeParse(args);
      return parsed.success ? { verb, args: parsed.data } : "reject";
    }
    case "exec":
    case "run":
      return execArgs(verb, args, lease);
    case "signal": {
      const parsed = SignalRequestSchema.shape.args.safeParse(args);
      return parsed.success ? { verb, args: parsed.data } : "reject";
    }
    case "git-in":
      return gitInArgs(args, lease);
    case "attach":
    case "fs":
    case "sync-out":
    case "export-plan":
    case "export-read":
      return "reject";
  }
}

/** What the node decides while a request's body is checked. */
export interface BodyChecks {
  /** Asked at each yield, because no activity is held yet that would abort a long check. */
  readonly authorized: () => boolean;
  /** Reserves memory for an archive's entries before they are decoded. */
  readonly reserveEntries: (bytes: number) => boolean;
}

async function inspectArchive(
  args: Extract<ParsedArgs, { verb: "sync-apply" }>,
  body: Uint8Array,
  lease: DataPlaneLease,
  { authorized, reserveEntries }: BodyChecks,
): Promise<ParsedArgs | Failure | "archiveQuota" | "bodyBudget" | "stopped"> {
  try {
    const archive = TarArchiveReader.takingOwnershipOf(body);
    const check = (): void => {
      if (!authorized()) throw new SyncLeaseInvalid();
    };
    const inspected = await archive.inspectOwned(undefined, check, reserveEntries);
    return inspected.expandedBytes > transferLimit(lease) ? "quota" : { ...args, archive };
  } catch (error) {
    if (error instanceof SyncCapacity) return "bodyBudget";
    if (error instanceof SyncQuota) return "archiveQuota";
    if (error instanceof SyncLeaseInvalid) return "stopped";
    // Archive policy runs after workspace admission, unlike byte framing and quota checks.
    if (error instanceof SyncReject) return args;
    throw error;
  }
}

/** "stopped" means that `authorized` answered no before a long line was read to its end. */
export async function validateArguments(
  line: RequestLine,
  lease: DataPlaneLease,
  authorized: () => boolean,
): Promise<ParsedArgs | Failure | "duplicateKeys" | "stopped"> {
  if (line.repeatedName) return "duplicateKeys";
  const header = await line.take(() => !authorized());
  return header === undefined ? "stopped" : parse(header, lease);
}

/** Reads exactly `bytes` and then the end of input. */
async function readToEnd(
  pipe: RequestPipe,
  bytes: number,
): Promise<Uint8Array | "reject" | "bodyTimeout"> {
  try {
    return (await pipe.body(bytes)) ?? "reject";
  } catch (error) {
    return error instanceof ReadDeadlineExceeded ? "bodyTimeout" : "reject";
  }
}

export async function validateEnd(
  pipe: RequestPipe,
): Promise<"reject" | "bodyTimeout" | undefined> {
  const end = await readToEnd(pipe, 0);
  return typeof end === "string" ? end : undefined;
}

/** Reads the body and checks it; "stopped" means that `authorized` answered no. */
export async function validateBody(
  pipe: RequestPipe,
  args: ParsedArgs,
  lease: DataPlaneLease,
  checks: BodyChecks,
): Promise<ParsedArgs | Failure | "bodyTimeout" | "archiveQuota" | "bodyBudget" | "stopped"> {
  // The end of any other request's input came before its arguments were built.
  if (args.verb !== "sync-apply" && args.verb !== "git-in") return args;
  const body = await readToEnd(pipe, args.args.bytes);
  if (typeof body === "string") return body;
  return args.verb === "git-in"
    ? { ...args, body }
    : await inspectArchive(args, body, lease, checks);
}
