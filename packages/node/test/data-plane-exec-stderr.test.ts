import type { ExecRequest } from "@cell/contract";

import { type IsolationChild, runStructuredExec } from "@cell/executor";
import { expect, test } from "bun:test";

import type { DataPlaneVerbHandlers } from "../src/index.js";

import { ReplyPipe } from "../src/data-plane/result.js";
import { encode, exchange, execArgs, line } from "./data-plane-fixtures.js";

type ExecContext = Parameters<DataPlaneVerbHandlers["exec"]>[1];

function childPipe(): {
  stream: ReadableStream<Uint8Array>;
  push: (text: string, settled?: () => boolean) => Promise<void>;
  close: () => Promise<void>;
} {
  const ready = Promise.withResolvers<ReadableStreamDefaultController<Uint8Array>>();
  return {
    stream: new ReadableStream<Uint8Array>({
      start(controller): void {
        ready.resolve(controller);
      },
    }),
    async push(text, settled): Promise<void> {
      const controller = await ready.promise;
      controller.enqueue(encode(text));
      // Poll an observable condition, never more than 100 turns: the sink when the caller names
      // one, otherwise the reader draining the queued chunk.
      for (let turn = 0; turn < 100; turn += 1) {
        await Bun.sleep(0);
        if (settled === undefined ? (controller.desiredSize ?? 0) > 0 : settled()) return;
      }
    },
    async close(): Promise<void> {
      (await ready.promise).close();
    },
  };
}

function fakeChild(): {
  stdout: ReturnType<typeof childPipe>;
  stderr: ReturnType<typeof childPipe>;
  child: IsolationChild;
  finish: () => Promise<void>;
} {
  const stdout = childPipe();
  const stderr = childPipe();
  const exited = Promise.withResolvers<Awaited<IsolationChild["exited"]>>();
  return {
    stdout,
    stderr,
    child: { stdout: stdout.stream, stderr: stderr.stream, exited: exited.promise },
    async finish(): Promise<void> {
      await Promise.all([stdout.close(), stderr.close()]);
      exited.resolve({ rc: 0, cpuS: 0, peakRssKiB: 0 });
    },
  };
}

async function execute(
  child: IsolationChild,
  args: ExecRequest["args"],
  context: Pick<ExecContext, "stdout" | "stderr" | "signal">,
): ReturnType<DataPlaneVerbHandlers["exec"]> {
  const result = await runStructuredExec({
    ...context,
    args,
    kind: "check",
    limits: { memGiB: 1, cpuPct: 100, pids: 10, timeoutS: 5, outputMaxBytes: 1024 },
    allowedEnv: new Set(Object.keys(args.env)),
    isCredentialValue: () => false,
    clock: { now: (): number => 0, schedule: (): (() => undefined) => (): undefined => undefined },
    unit: {
      spawn: () => Promise.resolve(child),
      kill: () => Promise.resolve(),
      cleanup: () => Promise.resolve(),
    },
  });
  return result.ok
    ? { ok: true, reply: result.result, outputLimited: result.outputLimited }
    : { ok: false, error: result.error, outputLimited: result.outputLimited };
}

// Kills: classifying only retained bytes, emitting discarded bytes, treating a partial prefix at EOF as a match, or adding a newline/escape when the cap lands exactly on an LF.
test.each([
  { chunks: ["@@SANDBOX-RC 0 0 0 0@@\n"], cap: 4, expected: "\\@@SA" },
  { chunks: ["@@SA", "NDB", "OX-RC 0 0 0 0@@\n"], cap: 4, expected: "\\@@SA" },
  { chunks: ["@@SANDBOX-", "discarded\n"], cap: 10, expected: "\\@@SANDBOX-" },
  { chunks: ["sandbox-exec: discarded\n"], cap: 4, expected: "\\sand" },
  { chunks: ["\\discarded\n"], cap: 1, expected: "\\\\" },
  { chunks: ["@@SA"], cap: 4, expected: "@@SA" },
  { chunks: ["@@SA", "NDB"], cap: 4, expected: "@@SA" },
  { chunks: ["@@SA", "ND", "Y\n@@SANDBOX-"], cap: 4, expected: "@@SA" },
  { chunks: ["ok\n", "@@SANDBOX-RC 0 0 0 0@@\n"], cap: 3, expected: "ok" },
])("classifies capped child stderr $chunks at cap $cap", async ({ chunks, cap, expected }) => {
  const fake = fakeChild();
  const result = await exchange({
    command: "exec",
    chunks: [encode(line("exec", { ...execArgs, outputMaxBytes: cap }))],
    handlers: {
      async exec({ args }, context): ReturnType<DataPlaneVerbHandlers["exec"]> {
        const pending = execute(fake.child, { ...args, stdin: null }, context);
        for (const chunk of chunks) await fake.stderr.push(chunk);
        await fake.finish();
        return await pending;
      },
    },
  });
  expect(result).toMatchObject({
    sshExit: 0,
    stderr: `${expected}\n@@SANDBOX-OUTPUT-LIMIT@@\n@@SANDBOX-RC 0 0 0 0@@\n`,
  });
});

// Kills: losing a pending stderr match when stdout consumes the last retained byte, or escaping a wholly discarded line.
test.each([
  { head: "@@SA", tail: "NDBOX-RC 0 0 0 0@@\n", stdout: "a", stderr: "\\@@SA\n" },
  { head: "", tail: "@@SANDBOX-RC 0 0 0 0@@\n", stdout: "abcde", stderr: "" },
])("stdout can fill the cap with stderr head $head", async ({ head, tail, stdout, stderr }) => {
  const fake = fakeChild();
  const result = await exchange({
    command: "exec",
    chunks: [encode(line("exec", { ...execArgs, outputMaxBytes: 5 }))],
    handlers: {
      async exec({ args }, context): ReturnType<DataPlaneVerbHandlers["exec"]> {
        const pending = execute(fake.child, { ...args, stdin: null }, context);
        await fake.stderr.push(head);
        await fake.stdout.push("abcdef");
        await fake.stderr.push(tail);
        await fake.finish();
        return await pending;
      },
    },
  });
  expect(result).toMatchObject({
    sshExit: 0,
    stdout,
    stderr: `${stderr}@@SANDBOX-OUTPUT-LIMIT@@\n@@SANDBOX-RC 0 0 0 0@@\n`,
  });
});

// Kills: buffering ordinary stderr until LF/EOF, or releasing a possible control prefix before classification.
test("streams ordinary partial stderr but waits for a possible control prefix", async () => {
  const fake = fakeChild();
  let stderr = "";
  const output = new ReplyPipe({
    stdout: (): undefined => undefined,
    stderr: (bytes): void => {
      stderr += Buffer.from(bytes).toString();
    },
  });
  const pending = execute(
    fake.child,
    { ...execArgs, argv: ["tool"], stdin: null },
    { ...output.stream, signal: new AbortController().signal },
  );
  try {
    await fake.stderr.push("ok", () => stderr.length >= 2);
    expect(stderr).toBe("ok");
    await fake.stderr.push("\n", () => stderr.length >= 3);
    await fake.stderr.push("@@SA");
    expect(stderr).toBe("ok\n");
    await fake.stderr.push("NDBOX-", () => stderr.length >= 14);
    expect(stderr).toBe("ok\n\\@@SANDBOX-");
  } finally {
    await fake.finish();
    await pending;
  }
});
