import {
  type DataPlaneVerb,
  type DeferReason,
  encodeDataPlaneError,
  type NodeSandboxRefusal,
} from "@cell/contract";
import {
  type ClientGrant,
  createExchangeConnect,
  type DataExchange,
  type DataExchangeReply,
  DeferError,
  type RunClientDependencies,
  runClientOutcome,
  type RunClientOutcome,
} from "@cell/sdk";
import { expect, test } from "bun:test";

import {
  argv,
  dependencies,
  grant,
  hello,
  leased,
  local,
  recordOutput,
} from "./client-fixtures.js";

type ExchangeCall = { readonly verb: DataPlaneVerb; readonly stdin: Uint8Array };
type ExchangeHandler = (call: ExchangeCall) => DataExchangeReply;
type OutputSinks = Pick<RunClientDependencies, "writeStdout" | "writeStderr">;

function reply(stdout = "", stderr = "", rc = 0): DataExchangeReply {
  const encoder = new TextEncoder();
  return { stdout: encoder.encode(stdout), stderr: encoder.encode(stderr), rc };
}

function resultReply(rc: number, stdout = "", stderr = ""): DataExchangeReply {
  return reply(stdout, `${stderr}@@SANDBOX-RC ${String(rc)} 0.010 0.000 128@@\n`, rc);
}

function baselineReply(verb: DataPlaneVerb): DataExchangeReply {
  if (verb === "hello") return reply(hello());
  if (verb === "sync-plan") return reply('{"planId":"plan","need":[],"remove":[]}\n');
  if (verb === "sync-apply") return reply('{"applied":0,"bytes":1024}\n');
  if (verb === "prepare") {
    return reply(`{"cacheKey":"${"a".repeat(64)}","hit":true,"secs":0}\n`);
  }
  if (verb === "exec") return resultReply(0);
  throw new Error(`unexpected verb ${verb}`);
}

function fakeNode(overrides: Partial<Record<DataPlaneVerb, ExchangeHandler>> = {}): {
  exchange: DataExchange;
  calls: ExchangeCall[];
} {
  const calls: ExchangeCall[] = [];
  return {
    calls,
    exchange: async (verb, stdin): Promise<DataExchangeReply> => {
      const chunks: Uint8Array[] = [];
      for await (const chunk of stdin) chunks.push(chunk);
      const call = { verb, stdin: Buffer.concat(chunks) };
      calls.push(call);
      const handler = overrides[verb];
      return handler === undefined ? baselineReply(verb) : handler(call);
    },
  };
}

function exchangeDeps(
  exchange: DataExchange,
  sinks: OutputSinks,
  overrides: Partial<RunClientDependencies> = {},
  acquired: ClientGrant = grant(),
): RunClientDependencies {
  const base = dependencies({ ...sinks, ...overrides });
  return {
    ...base,
    control: { ...base.control, acquire: () => Promise.resolve(acquired) },
    connect: createExchangeConnect(exchange),
  };
}

function expectedOutcome(
  rc: number,
  deferReason: DeferReason | undefined,
  stdout: string,
  stderr: string,
  stdoutTruncated = false,
  stderrTruncated = false,
): RunClientOutcome {
  return { rc, deferReason, stdout, stderr, stdoutTruncated, stderrTruncated };
}

function deferMarker(reason: DeferReason): string {
  return `llamactl sandbox: DEFER ${reason}\n`;
}

function refusalDeps(reason: NodeSandboxRefusal, sinks: OutputSinks): RunClientDependencies {
  const base = dependencies(sinks);
  return {
    ...base,
    control: {
      ...base.control,
      acquire: () => Promise.resolve({ ok: false, reason, detail: "fixture" }),
    },
  };
}

// Kills: classifying usage as client_error or manufacturing a defer reason for a parse refusal.
test("usage returns exit 64 without a defer reason or output", async () => {
  const output = recordOutput();
  const result = await runClientOutcome(["run", "--class", "test"], dependencies(output.sinks));
  expect(result).toEqual(expectedOutcome(64, undefined, "", ""));
  expect(output.stdout()).toBe("");
  expect(output.stderr()).toBe("");
});

// Kills: replacing the typed admission refusal with rc alone or changing the stream payload returned to the candidate-order policy.
test.each(["SandboxDisabled", "Draining", "KindNotOffered"] as const)(
  "candidate-order row reports the %s attempt outcome without a data-plane connection",
  async (reason) => {
    const output = recordOutput();
    let connections = 0;
    const base = refusalDeps(reason, output.sinks);
    const outcome = await runClientOutcome(argv, {
      ...base,
      connect: () => {
        connections += 1;
        return Promise.reject(new Error("unexpected connection"));
      },
    });
    expect(outcome).toEqual(expectedOutcome(75, reason, "", deferMarker(reason)));
    expect(connections).toBe(0);
    expect(output.stdout()).toBe(outcome.stdout);
    expect(output.stderr()).toBe(outcome.stderr);
  },
);

// Kills: merging ssh establishment and data-plane transport failure into one reason the down-mark row cannot use.
test("down-marks row distinguishes ssh and transport outcomes", async () => {
  const sshOutput = recordOutput();
  const sshOutcome = await runClientOutcome(
    argv,
    leased(
      {},
      {
        ...sshOutput.sinks,
        connect: () => Promise.reject(new Error("connection failed")),
      },
    ),
  );
  expect(sshOutcome).toEqual(expectedOutcome(75, "ssh", "", deferMarker("ssh")));
  expect(sshOutput.stderr()).toBe(sshOutcome.stderr);

  const transportOutput = recordOutput();
  const { exchange } = fakeNode({ hello: () => reply("malformed\n") });
  const transportOutcome = await runClientOutcome(
    argv,
    exchangeDeps(exchange, transportOutput.sinks),
  );
  expect(transportOutcome).toEqual(expectedOutcome(75, "transport", "", deferMarker("transport")));
  expect(transportOutput.stderr()).toBe(transportOutcome.stderr);
});

// Kills: reclassifying a control-plane acquire rejection as transport or a crash and losing the UNAUTHORIZED row's reason.
test("pre-exec row reports a control-plane UNAUTHORIZED failure before connecting", async () => {
  const output = recordOutput();
  let connections = 0;
  const base = dependencies(output.sinks);
  const outcome = await runClientOutcome(argv, {
    ...base,
    control: {
      ...base.control,
      // createControl throws this reason for a per-node tRPC UNAUTHORIZED reply; concrete-control.test.ts pins that mapping.
      acquire: () => Promise.reject(new DeferError("client_error")),
    },
    connect: () => {
      connections += 1;
      return Promise.reject(new Error("unexpected connection"));
    },
  });
  expect(outcome).toEqual(expectedOutcome(75, "client_error", "", deferMarker("client_error")));
  expect(connections).toBe(0);
  expect(output.stderr()).toBe(outcome.stderr);
});

function nodeError(
  code: "preempted" | "tool_missing" | "unavailable",
  message: string,
): DataExchangeReply {
  const error = encodeDataPlaneError({ code, message, sshExit: 69 });
  return reply("", error.line, error.sshExit);
}

type PreExecRow = {
  readonly reason: DeferReason;
  readonly replies: Partial<Record<DataPlaneVerb, ExchangeHandler>>;
  readonly expectedVerbs: readonly DataPlaneVerb[];
  readonly lockfile: boolean;
  readonly refusal: Pick<RunClientOutcome, "deferRefusal">;
};

const preExecRows: readonly PreExecRow[] = [
  {
    reason: "ContractMismatch",
    replies: { hello: () => reply('{"protocol":3,"contract":"v2"}\n') },
    expectedVerbs: ["hello"],
    lockfile: false,
    refusal: {},
  },
  {
    reason: "transport",
    replies: { "sync-plan": () => reply("malformed\n") },
    expectedVerbs: ["hello", "sync-plan"],
    lockfile: false,
    refusal: {},
  },
  {
    reason: "ToolchainMissing",
    replies: { prepare: () => nodeError("tool_missing", "Missing toolchain") },
    expectedVerbs: ["hello", "sync-plan", "sync-apply", "prepare"],
    lockfile: true,
    refusal: { deferRefusal: "tool_missing" },
  },
  {
    reason: "preempted",
    replies: { "sync-plan": () => nodeError("preempted", "Lease preempted") },
    expectedVerbs: ["hello", "sync-plan"],
    lockfile: false,
    refusal: { deferRefusal: "preempted" },
  },
  {
    reason: "client_error",
    replies: { "sync-plan": () => nodeError("unavailable", "Verb unavailable") },
    expectedVerbs: ["hello", "sync-plan"],
    lockfile: false,
    refusal: { deferRefusal: "unavailable" },
  },
];

const preparedLocal = {
  ...local,
  snapshot: { ...local.snapshot, lockfile: { digest: "a".repeat(64) }, bunVersion: "1.4.3" },
};

// Kills: flattening distinct pre-exec failure classifications into client_error, dropping or inventing the node's refusal code, or reporting execution input that was never sent.
test.each(preExecRows)("pre-exec row reports %j before any execution request", async (row) => {
  const output = recordOutput();
  const { exchange, calls } = fakeNode(row.replies);
  const outcome = await runClientOutcome(
    argv,
    exchangeDeps(exchange, output.sinks, {
      readLocal: () => Promise.resolve(row.lockfile ? preparedLocal : local),
    }),
  );
  expect(outcome).toEqual({
    ...expectedOutcome(75, row.reason, "", deferMarker(row.reason)),
    ...row.refusal,
  });
  expect(calls.map(({ verb }) => verb)).toEqual([...row.expectedVerbs]);
  expect(calls.some(({ verb }) => verb === "exec")).toBe(false);
  expect(output.stderr()).toBe(outcome.stderr);
});

// Kills: dropping the post-exec distinction between transport and preemption, dropping the node's refusal code, or discarding partial child output from the structured result.
test("once-execution-may-have-begun row preserves retry reasons and partial output", async () => {
  const transportOutput = recordOutput();
  const transportNode = fakeNode({
    exec: () => {
      throw new Error("connection dropped");
    },
  });
  const transportOutcome = await runClientOutcome(
    argv,
    exchangeDeps(transportNode.exchange, transportOutput.sinks),
  );
  expect(transportOutcome).toEqual(expectedOutcome(75, "transport", "", deferMarker("transport")));
  expect(transportNode.calls.at(-1)?.verb).toBe("exec");

  const preemptedOutput = recordOutput();
  const error = encodeDataPlaneError({
    code: "preempted",
    message: "Lease preempted",
    sshExit: 69,
  });
  const preemptedNode = fakeNode({
    exec: () => reply("partial-out\n", `partial-err\n${error.line}`, error.sshExit),
  });
  const preemptedOutcome = await runClientOutcome(
    argv,
    exchangeDeps(preemptedNode.exchange, preemptedOutput.sinks),
  );
  expect(preemptedOutcome).toEqual({
    ...expectedOutcome(
      75,
      "preempted",
      "partial-out\n",
      `partial-err\n${deferMarker("preempted")}`,
    ),
    deferRefusal: "preempted",
  });
  expect(preemptedNode.calls.at(-1)?.verb).toBe("exec");
  expect(preemptedOutput.stdout()).toBe(preemptedOutcome.stdout);
  expect(preemptedOutput.stderr()).toBe(preemptedOutcome.stderr);
});

// Kills: deriving a defer reason from exit code 75 rather than the client classification and misreading an authoritative child result.
test("once-execution-may-have-begun row keeps a child rc 75 authoritative", async () => {
  const output = recordOutput();
  const { exchange, calls } = fakeNode({
    exec: () => resultReply(75, "child-out\n", "child-err\n"),
  });
  const result = await runClientOutcome(argv, exchangeDeps(exchange, output.sinks));
  expect(result).toEqual(expectedOutcome(75, undefined, "child-out\n", "child-err\n"));
  expect(calls.map(({ verb }) => verb)).toEqual(["hello", "sync-plan", "sync-apply", "exec"]);
  expect(output.stdout()).toBe(result.stdout);
  expect(output.stderr()).toBe(result.stderr);
});

// Kills: letting an output sink failure escape as an authoritative child result or capturing a write that failed.
test("a failed stdout write becomes client_error without captured stdout", async () => {
  const stderr: string[] = [];
  const { exchange } = fakeNode({
    exec: () => resultReply(0, "child-out\n", "child-err\n"),
  });
  const result = await runClientOutcome(
    argv,
    exchangeDeps(exchange, {
      writeStdout: () => {
        throw new Error("stdout sink");
      },
      writeStderr: (text) => {
        stderr.push(text);
      },
    }),
  );
  expect(result).toEqual(expectedOutcome(75, "client_error", "", deferMarker("client_error")));
  expect(stderr.join("")).toBe(result.stderr);
});

// Kills: capturing only child output writes and dropping independently written cache evidence from the stream payload.
test("structured outcome includes cache evidence in the stderr payload", async () => {
  const output = recordOutput();
  const { exchange } = fakeNode({
    exec: () => resultReply(0, "child-out\n", "child-err\n"),
  });
  const result = await runClientOutcome(
    argv,
    exchangeDeps(exchange, output.sinks, {
      readLocal: () => Promise.resolve(preparedLocal),
    }),
  );
  expect(result).toEqual(
    expectedOutcome(0, undefined, "child-out\n", "llamactl sandbox: CACHE_HIT 1\nchild-err\n"),
  );
  expect(output.stderr()).toBe(result.stderr);
});

// Kills: buffering unbounded output for the structured copy or truncating the independent sink stream.
test("bounds the captured stdout copy without bounding forwarding to the caller sink", async () => {
  const captureLimit = 16 * 1024 * 1024;
  const child = "x".repeat(captureLimit + 1);
  const acquired = {
    ...grant(),
    limits: { ...grant().limits, outputMaxBytes: 20 * 1024 * 1024 },
  };
  const output = recordOutput();
  const { exchange } = fakeNode({ exec: () => resultReply(0, child) });
  const result = await runClientOutcome(argv, exchangeDeps(exchange, output.sinks, {}, acquired));
  expect(result.rc).toBe(0);
  expect(result.deferReason).toBeUndefined();
  expect(result.stdout).toHaveLength(captureLimit);
  expect(result.stdoutTruncated).toBe(true);
  expect(result.stderrTruncated).toBe(false);
  expect(output.stdout()).toHaveLength(child.length);
});
