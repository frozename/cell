import type { ExecRequest } from "@cell/contract";

import { type IsolationChild, runStructuredExec } from "@cell/executor";
import { expect, test } from "bun:test";

import type { DataPlaneVerbHandlers } from "../src/index.js";

import { ReplyPipe } from "../src/data-plane/result.js";
import { encode, exchange, execArgs, line } from "./data-plane-fixtures.js";

type ExecContext = Parameters<DataPlaneVerbHandlers["exec"]>[1];

async function beforeDeadline(pending: Promise<void>, message: string): Promise<void> {
  const deadline = Promise.withResolvers<never>();
  const timer = setTimeout(() => {
    deadline.reject(new Error(message));
  }, 1000);
  try {
    await Promise.race([pending, deadline.promise]);
  } finally {
    clearTimeout(timer);
  }
}

function childPipe(): {
  stream: ReadableStream<Uint8Array>;
  push: (text: string) => Promise<void>;
  close: () => Promise<void>;
} {
  const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
  const writer = writable.getWriter();
  return {
    stream: readable,
    async push(text): Promise<void> {
      await beforeDeadline(writer.write(encode(text)), "Exec did not consume child output");
    },
    close: (): Promise<void> => writer.close(),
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
        await Bun.sleep(0);
        await fake.stdout.push("abcdef");
        await Bun.sleep(0);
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
  let onWrite: (() => void) | undefined;
  async function pushAndWaitForStderr(text: string, length: number): Promise<void> {
    const written = Promise.withResolvers<undefined>();
    onWrite = (): void => {
      if (stderr.length >= length) written.resolve(undefined);
    };
    try {
      await Promise.all([
        fake.stderr.push(text),
        beforeDeadline(written.promise, "Expected more bytes in the stderr sink"),
      ]);
    } finally {
      onWrite = undefined;
    }
  }
  const output = new ReplyPipe({
    stdout: (): undefined => undefined,
    stderr: (bytes): void => {
      stderr += Buffer.from(bytes).toString();
      onWrite?.();
    },
  });
  const pending = execute(
    fake.child,
    { ...execArgs, argv: ["tool"], stdin: null },
    { ...output.stream, signal: new AbortController().signal },
  );
  try {
    await pushAndWaitForStderr("ok", 2);
    expect(stderr).toBe("ok");
    await pushAndWaitForStderr("\n", 3);
    await fake.stderr.push("@@SA");
    await Bun.sleep(0);
    expect(stderr).toBe("ok\n");
    await pushAndWaitForStderr("NDBOX-", 14);
    expect(stderr).toBe("ok\n\\@@SANDBOX-");
  } finally {
    await fake.finish();
    await pending;
  }
});
