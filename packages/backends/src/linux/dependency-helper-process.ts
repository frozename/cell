import { PrepareInputError } from "@cell/executor";
import { fileURLToPath } from "node:url";

import type { HelperLauncher } from "./helper-launcher.js";
import type { CommandRequest, CommandResult } from "./process.js";
import type { MoveRequest, MoveRunner } from "./workspace-move-process.js";

import { type DependencyAction, dependencyExit } from "./dependency-helper.js";
import { inputOutputCap, inputRejections } from "./dependency-inputs.js";
import { HelperIdentityChanged } from "./helper-entry-validation.js";
import { text } from "./validation.js";

export interface DependencyCommands {
  readonly base: (argv: readonly string[], extras?: Partial<CommandRequest>) => CommandRequest;
  readonly run: (request: CommandRequest) => Promise<CommandResult>;
}

export interface DependencyHelperCommands extends DependencyCommands {
  readonly launcher: HelperLauncher;
  /** Runs the helpers that change the cache, and tells whether every process of one has ended. */
  readonly runMove: MoveRunner;
}

export interface DependencyHelperResult {
  readonly code: number;
  readonly stdout: Uint8Array;
  /** False when a process of a helper that changes the cache may still run. */
  readonly ended: boolean;
}

const nothing = new Uint8Array();

async function runToItsEnd(
  commands: DependencyHelperCommands,
  request: MoveRequest,
): Promise<DependencyHelperResult> {
  const end = await commands.runMove(request);
  if (end.kind === "exited" && !end.outputLimitReached)
    return { code: end.code, stdout: end.stdout, ended: true };
  return {
    code: dependencyExit.unavailable,
    stdout: nothing,
    ended: end.kind !== "unconfirmed",
  };
}

export const dependencyHelperSource = fileURLToPath(
  new URL("./dependency-helper.ts", import.meta.url),
);

interface HelperOptions {
  readonly body?: unknown;
  readonly signal?: AbortSignal;
}

function requestInput({ body, signal }: HelperOptions): Pick<CommandRequest, "signal" | "stdin"> {
  return {
    ...(signal === undefined ? {} : { signal }),
    ...(body === undefined ? {} : { stdin: new TextEncoder().encode(JSON.stringify(body)) }),
  };
}

export async function runDependencyHelper(
  commands: DependencyHelperCommands,
  action: DependencyAction,
  args: string[],
  options: HelperOptions = {},
): Promise<DependencyHelperResult> {
  let argv: string[];
  try {
    argv = commands.launcher.argv("dependency", action, args);
  } catch (error) {
    if (!(error instanceof HelperIdentityChanged)) throw error;
    return { code: dependencyExit.unavailable, stdout: nothing, ended: true };
  }
  const timeoutMs = action === "publish" || action === "verify" ? 300_000 : 60_000;
  const request = commands.base(argv, {
    timeoutMs,
    outputMaxBytes: action === "inputs" ? inputOutputCap + 1024 : 4096,
    ...requestInput(options),
  });
  if (action === "publish" || action === "discard")
    return await runToItsEnd(commands, { ...request, timeoutMs });
  const result = await commands.run(request);
  if (result.timedOut || result.outputLimitReached || options.signal?.aborted === true)
    return { code: dependencyExit.unavailable, stdout: nothing, ended: true };
  if (action === "inputs" && result.code === dependencyExit.reject) {
    const message = text(result.stderr);
    throw new PrepareInputError(
      inputRejections.has(message) ? message : "Invalid dependency inputs",
    );
  }
  return { code: result.code, stdout: result.stdout, ended: true };
}
