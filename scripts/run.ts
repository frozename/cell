export interface RunResult {
  readonly code: number;
  readonly stdout: string;
}

/** Runs a command to completion, inheriting stderr. Async on purpose: no sync subprocesses anywhere. */
export async function run(cmd: readonly string[], cwd: string = process.cwd()): Promise<RunResult> {
  const proc = Bun.spawn([...cmd], { cwd, stdout: "pipe", stderr: "inherit" });
  const [stdout, code] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
  return { code, stdout };
}

/** Runs a command with inherited stdio and returns its exit code. */
export async function runInherit(
  cmd: readonly string[],
  cwd: string = process.cwd(),
): Promise<number> {
  const proc = Bun.spawn([...cmd], { cwd, stdout: "inherit", stderr: "inherit", stdin: "ignore" });
  return await proc.exited;
}

export async function gitLines(args: readonly string[], cwd?: string): Promise<string[]> {
  const result = await run(["git", "-c", "core.quotePath=false", ...withNul(args)], cwd);
  if (result.code !== 0) {
    throw new Error(`git ${args.join(" ")} failed with exit ${String(result.code)}`);
  }
  return result.stdout.split("\0").filter((entry) => entry !== "");
}

function withNul(args: readonly string[]): string[] {
  const [command, ...rest] = args;
  return command === undefined ? [] : [command, "-z", ...rest];
}
