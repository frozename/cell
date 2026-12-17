import { type ExecOptions, runExec, runStructuredExec } from "@cell/executor";
import { expect, test } from "bun:test";

import { FakeBackend, FakeClock } from "./fakes.js";

async function runChild<T>(
  run: (options: ExecOptions) => Promise<T>,
  timeout: boolean,
): Promise<{
  result: T;
  stdout: string;
  stderr: string;
}> {
  const { unit } = new FakeBackend();
  const clock = new FakeClock();
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  let stdout = "";
  let stderr = "";
  const result = run({
    unit,
    clock,
    kind: "check",
    limits: { memGiB: 1, cpuPct: 100, pids: 16, timeoutS: 10, outputMaxBytes: 100 },
    args: {
      execId: "sample",
      argv: ["bun", "tools/task"],
      cwd: ".",
      env: {},
      stdin: null,
      timeoutS: 5,
      outputMaxBytes: 7,
    },
    allowedEnv: new Set(),
    isCredentialValue: () => false,
    signal: new AbortController().signal,
    stdout: (bytes) => {
      stdout += decoder.decode(bytes);
    },
    stderr: (bytes) => {
      stderr += decoder.decode(bytes);
    },
  });
  unit.stdout.controller.enqueue(encoder.encode("out"));
  await Bun.sleep(0);
  unit.stderr.controller.enqueue(encoder.encode("@@SANDBOX-RC child@@\n"));
  unit.closePipes();
  if (timeout) clock.advance(5000);
  else unit.exit(7);
  return { result: await result, stdout, stderr };
}

// Kills: escaping or framing structured output, using independent stream caps, or dropping timeout metadata.
test.each([false, true])(
  "structured output and legacy framing share a capped child (timeout: %s)",
  async (timeout) => {
    const core = await runChild(runStructuredExec, timeout);
    const legacy = await runChild(runExec, timeout);
    const rc = timeout ? 124 : 7;
    const coreResult = timeout
      ? { rc, secs: 5, cpuS: 0, peakRssKiB: 0, timedOut: true }
      : { rc, secs: 0, cpuS: 0.125, peakRssKiB: 42, timedOut: false };
    const timeoutLine = timeout ? "sandbox-exec: task timed out after 5s\n" : "";
    const usage = timeout ? "5 0 0" : "0 0.125 42";
    expect(core).toEqual({
      result: { ok: true, result: coreResult, outputLimited: true, retireSlot: false },
      stdout: "out",
      stderr: "@@SA",
    });
    expect(legacy).toEqual({
      result: { sshExit: rc, retireSlot: false },
      stdout: "out",
      stderr: `\\@@SA\n@@SANDBOX-OUTPUT-LIMIT@@\n${timeoutLine}@@SANDBOX-RC ${String(rc)} ${usage}@@\n`,
    });
  },
);

// Kills: checking lease cancellation only before consulting the environment policy.
test("termination during environment validation wins before spawn", async () => {
  const core = await runChild((options) => {
    const controller = new AbortController();
    return runStructuredExec({
      ...options,
      signal: controller.signal,
      args: { ...options.args, env: { MODE: "sample" } },
      allowedEnv: new Set(["MODE"]),
      isCredentialValue: (): boolean => {
        controller.abort("preempted");
        return false;
      },
    });
  }, false);
  expect(core).toEqual({
    result: {
      ok: false,
      error: { code: "preempted", sshExit: 69, message: "Lease preempted" },
      outputLimited: false,
      retireSlot: false,
    },
    stdout: "",
    stderr: "",
  });
});

// Kills: reporting a workspace quota breach as unavailable, or as the child's own exit.
test("a workspace quota breach is reported as the quota code", async () => {
  const { unit } = new FakeBackend();
  const pending = runStructuredExec({
    unit,
    clock: new FakeClock(),
    kind: "check",
    limits: { memGiB: 1, cpuPct: 100, pids: 16, timeoutS: 10, outputMaxBytes: 100 },
    args: {
      execId: "sample",
      argv: ["bun", "tools/task"],
      cwd: ".",
      env: {},
      stdin: null,
      timeoutS: 5,
      outputMaxBytes: 7,
    },
    allowedEnv: new Set(),
    isCredentialValue: () => false,
    signal: new AbortController().signal,
    stdout: (): void => undefined,
    stderr: (): void => undefined,
  });
  unit.closePipes();
  unit.breachQuota();
  expect(await pending).toEqual({
    ok: false,
    error: { code: "quota", sshExit: 65, message: "Requested limits exceed the grant" },
    outputLimited: false,
    retireSlot: false,
  });
});
