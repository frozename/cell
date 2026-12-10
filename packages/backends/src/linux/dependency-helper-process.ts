import { PrepareInputError } from "@cell/executor";
import { fileURLToPath } from "node:url";

import type { CommandRequest, CommandResult } from "./process.js";

import { type DependencyAction, dependencyExit } from "./dependency-helper.js";
import { inputOutputCap, inputRejections } from "./dependency-inputs.js";
import { text } from "./validation.js";

export interface DependencyCommands {
  readonly base: (argv: readonly string[], extras?: Partial<CommandRequest>) => CommandRequest;
  readonly run: (request: CommandRequest) => Promise<CommandResult>;
}

const helper = fileURLToPath(new URL("./dependency-helper.ts", import.meta.url));

export function dependencyHelperArguments(action: DependencyAction, ...args: string[]): string[] {
  const bun = Bun.argv[0];
  if (bun === undefined) throw new Error("Dependency helper runtime unavailable");
  return ["unshare", "--", bun, "--no-env-file", helper, action, ...args];
}

export async function runDependencyHelper(
  commands: DependencyCommands,
  action: DependencyAction,
  args: string[],
  options: { readonly body?: unknown; readonly signal?: AbortSignal } = {},
): Promise<{ code: number; stdout: Uint8Array }> {
  const result = await commands.run(
    commands.base(dependencyHelperArguments(action, ...args), {
      timeoutMs: action === "publish" || action === "verify" ? 300_000 : 60_000,
      outputMaxBytes: action === "inputs" ? inputOutputCap + 1024 : 4096,
      ...(options.signal === undefined ? {} : { signal: options.signal }),
      ...(options.body === undefined
        ? {}
        : { stdin: new TextEncoder().encode(JSON.stringify(options.body)) }),
    }),
  );
  if (result.timedOut || result.outputLimitReached || options.signal?.aborted === true)
    return { code: dependencyExit.unavailable, stdout: new Uint8Array() };
  if (action === "inputs" && result.code === dependencyExit.reject) {
    const message = text(result.stderr);
    throw new PrepareInputError(
      inputRejections.has(message) ? message : "Invalid dependency inputs",
    );
  }
  return { code: result.code, stdout: result.stdout };
}
