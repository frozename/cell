import {
  type DataPlaneVerb,
  encodeDataPlaneError,
  type ExecRequest,
  formatTimeoutMarker,
  type HelloRequest,
  type SyncApplyRequest,
} from "@cell/contract";
import {
  type ClientGrant,
  createExchangeConnect,
  type DataExchange,
  type DataExchangeReply,
  DeferError,
  runClient,
} from "@cell/sdk";
import { expect, test } from "bun:test";

import { argv, dependencies, grant, hello, verbs } from "./client-fixtures.js";

type ExchangeCall = { verb: DataPlaneVerb; stdin: Uint8Array };

function scripted(
  respond: (call: ExchangeCall) => DataExchangeReply,
  onInputError: (error: unknown) => void = (error): never => {
    throw error;
  },
): { exchange: DataExchange; calls: ExchangeCall[] } {
  const calls: ExchangeCall[] = [];
  return {
    calls,
    exchange: async (verb, stdin): Promise<DataExchangeReply> => {
      const chunks: Uint8Array[] = [];
      try {
        for await (const chunk of stdin) chunks.push(chunk);
      } catch (error: unknown) {
        onInputError(error);
      }
      const call = { verb, stdin: Buffer.concat(chunks) };
      calls.push(call);
      return respond(call);
    },
  };
}

function reply(stdout = "", stderr = "", rc = 0): DataExchangeReply {
  const encoder = new TextEncoder();
  return { stdout: encoder.encode(stdout), stderr: encoder.encode(stderr), rc };
}

const helloRequest: HelloRequest = { verb: "hello", execToken: grant().execToken, args: {} };
const applyRequest: SyncApplyRequest = {
  verb: "sync-apply",
  execToken: grant().execToken,
  args: { planId: "plan", bytes: 4 },
};
const execRequest: ExecRequest = {
  verb: "exec",
  execToken: grant().execToken,
  args: {
    argv: ["test-command"],
    cwd: ".",
    env: {},
    stdin: null,
    timeoutS: 2,
    execId: "exec",
    outputMaxBytes: 1000,
  },
};

async function* archive(): AsyncIterable<Uint8Array> {
  yield await Promise.resolve(Uint8Array.of(0, 255));
  yield Uint8Array.of(10, 42);
}

const captureError = (error: unknown): unknown => error;

// Kills: changing the request header framing, dispatching the wrong verb, or rewriting the hello reply.
test("exchanges one exact hello header and returns the reply line unchanged", async () => {
  const line = hello().replace('"protocol":3', '"protocol": 3');
  const { exchange, calls } = scripted(() => reply(line));
  const data = await createExchangeConnect(exchange)(grant());
  expect(await data.hello(helloRequest)).toBe(line);
  expect(calls).toEqual([
    { verb: "hello", stdin: Buffer.from(JSON.stringify(helloRequest) + "\n") },
  ]);
});

// Kills: hiding the code of a node refusal behind its shared defer reason, or reporting one for another failure.
test("a node refusal carries its code, and a refused request can be sent again", async () => {
  const answers = [
    reply("", encodeDataPlaneError({ code: "unavailable", sshExit: 69, message: "Busy" }).line, 69),
    reply("", encodeDataPlaneError({ code: "quota", sshExit: 65, message: "Full" }).line, 65),
    reply("not a reply"),
    reply(hello()),
  ].values();
  const { exchange } = scripted(() => answers.next().value ?? reply());
  const data = await createExchangeConnect(exchange)(grant());
  const send = (): Promise<unknown> => data.hello(helloRequest).catch(captureError);
  expect(await send()).toMatchObject({ reason: "client_error", refusal: "unavailable" });
  expect(await send()).toMatchObject({ reason: "client_error", refusal: "quota" });
  expect(await send()).toMatchObject({ reason: "transport", refusal: undefined });
  expect(await send()).toBe(hello());
});

// Kills: writing the archive out of order or accepting a sync-apply receipt with the wrong byte count.
test.each([4, 5])("streams the exact sync-apply body with receipt bytes %i", async (bytes) => {
  const { exchange, calls } = scripted(() => reply(JSON.stringify({ applied: 0, bytes }) + "\n"));
  const data = await createExchangeConnect(exchange)(grant());
  const outcome = await data.syncApply(applyRequest, archive()).then(() => "applied", captureError);
  if (bytes === 4) {
    expect(outcome).toBe("applied");
  } else {
    expect(outcome).toMatchObject({ reason: "transport" });
  }
  expect(calls).toEqual([
    {
      verb: "sync-apply",
      stdin: Buffer.concat([
        Buffer.from(JSON.stringify(applyRequest) + "\n"),
        Uint8Array.of(0, 255, 10, 42),
      ]),
    },
  ]);
});

// Kills: accepting a short or long archive when the exchange hides the stdin error and returns success.
test.each([3, 5])("rejects an archive of four bytes declared as %i", async (bytes) => {
  const inputErrors: unknown[] = [];
  const { exchange } = scripted(
    () => reply(JSON.stringify({ applied: 0, bytes }) + "\n"),
    (error) => inputErrors.push(error),
  );
  const data = await createExchangeConnect(exchange)(grant());
  const failure = await data
    .syncApply({ ...applyRequest, args: { ...applyRequest.args, bytes } }, archive())
    .catch(captureError);
  expect(failure).toBeInstanceOf(DeferError);
  expect(failure).toMatchObject({ reason: "client_error" });
  expect(inputErrors).toEqual([expect.objectContaining({ reason: "client_error" })]);
});

// Kills: forwarding the overrun chunk before rejecting the archive length.
test("does not forward an archive chunk that exceeds the declared length", async () => {
  const request = { ...applyRequest, args: { ...applyRequest.args, bytes: 3 } };
  const { exchange, calls } = scripted(
    () => reply('{"applied":0,"bytes":3}\n'),
    () => undefined,
  );
  const data = await createExchangeConnect(exchange)(grant());
  expect(await data.syncApply(request, archive()).catch(captureError)).toMatchObject({
    reason: "client_error",
  });
  expect(calls).toEqual([
    {
      verb: "sync-apply",
      stdin: Buffer.concat([Buffer.from(JSON.stringify(request) + "\n"), Uint8Array.of(0, 255)]),
    },
  ]);
});

// Kills: checking the reply size before propagating the archive length error.
test("reports an invalid archive length even when the exchange reply exceeds the cap", async () => {
  const request = { ...applyRequest, args: { ...applyRequest.args, bytes: 5 } };
  const { exchange } = scripted(
    () => ({ ...reply(), stdout: new Uint8Array(16 * 1024 * 1024 + 2) }),
    () => undefined,
  );
  const data = await createExchangeConnect(exchange)(grant());
  expect(await data.syncApply(request, archive()).catch(captureError)).toMatchObject({
    reason: "client_error",
  });
});

async function readChunks(stdin: ReadableStream<Uint8Array>, count: number): Promise<void> {
  const reader = stdin.getReader();
  try {
    for (let index = 0; index < count; index++) expect((await reader.read()).done).toBe(false);
  } finally {
    reader.releaseLock();
  }
}

async function* trackedArchive(onClose: () => void): AsyncIterable<Uint8Array> {
  try {
    yield await Promise.resolve(Uint8Array.of(0, 255));
    yield Uint8Array.of(10, 42);
  } finally {
    onClose();
  }
}

// Kills: cancelling stdin without returning the archive generator after the header.
test("closes the archive when the exchange cancels stdin after reading the header", async () => {
  let closed = 0;
  let closedAtCancel = 0;
  const data = await createExchangeConnect(async (_verb, stdin) => {
    await readChunks(stdin, 1);
    await stdin.cancel();
    closedAtCancel = closed;
    return reply('{"applied":0,"bytes":4}\n');
  })(grant());
  const failure = await data
    .syncApply(
      applyRequest,
      trackedArchive(() => closed++),
    )
    .catch(captureError);
  expect(failure).toMatchObject({ reason: "transport" });
  expect(closedAtCancel).toBe(1);
  expect(closed).toBe(1);
});

// Kills: leaving the archive open when the exchange rejects before reading the body.
test.each([0, 1])("closes the archive when the exchange rejects after %i reads", async (reads) => {
  let closed = 0;
  const data = await createExchangeConnect(async (_verb, stdin) => {
    await readChunks(stdin, reads);
    throw new Error("exchange failed");
  })(grant());
  const failure = await data
    .syncApply(
      applyRequest,
      trackedArchive(() => closed++),
    )
    .catch(captureError);
  expect(failure).toMatchObject({ reason: "transport" });
  expect(closed).toBe(1);
});

// Kills: losing an archive read error when the exchange hides it or rejects independently.
test.each(["resolves", "rejects"])(
  "reports an archive read failure when the exchange %s",
  async (outcome) => {
    async function* brokenArchive(): AsyncIterable<Uint8Array> {
      yield await Promise.resolve(Uint8Array.of(0));
      throw new Error("archive read failed");
    }
    const inputErrors: unknown[] = [];
    const { exchange } = scripted(
      () => reply('{"applied":0,"bytes":4}\n'),
      (error) => {
        inputErrors.push(error);
        if (outcome === "rejects") throw new Error("exchange failed");
      },
    );
    const data = await createExchangeConnect(exchange)(grant());
    const failure = await data.syncApply(applyRequest, brokenArchive()).catch(captureError);
    expect(failure).toBeInstanceOf(DeferError);
    expect(failure).toMatchObject({ reason: "client_error" });
    expect(inputErrors).toEqual([failure]);
  },
);

// Kills: trusting a success receipt without stdin EOF or leaving an incomplete archive open.
test.each([0, 1, 2, 3])(
  "closes incomplete stdin and rejects success after %i reads",
  async (reads) => {
    let closed = 0;
    const data = await createExchangeConnect(async (_verb, stdin) => {
      await readChunks(stdin, reads);
      return reply('{"applied":0,"bytes":4}\n');
    })(grant());
    const failure = await data
      .syncApply(
        applyRequest,
        trackedArchive(() => closed++),
      )
      .catch(captureError);
    expect(closed).toBe(1);
    expect(failure).toMatchObject({ reason: "transport" });
  },
);

const successTrailer = "@@SANDBOX-RC 0 0.010 0.000 128@@\n";

// Kills: skipping archive teardown when the exchange retains a stdin reader.
test("closes an incomplete archive even when the exchange still holds its reader", async () => {
  let closed = 0;
  const data = await createExchangeConnect(async (_verb, stdin) => {
    const reader = stdin.getReader();
    await reader.read();
    await reader.read();
    return reply('{"applied":0,"bytes":4}\n');
  })(grant());
  const failure = await data
    .syncApply(
      applyRequest,
      trackedArchive(() => closed++),
    )
    .catch(captureError);
  expect(failure).toMatchObject({ reason: "transport" });
  expect(closed).toBe(1);
});

// Kills: rejecting stdout when its length equals the inclusive exec reply cap.
test("accepts exec stdout at the reply cap", async () => {
  const cap = 2 * execRequest.args.outputMaxBytes + 65536;
  const stdout = "x".repeat(cap);
  const { exchange } = scripted(() => reply(stdout, successTrailer));
  const data = await createExchangeConnect(exchange)(grant());
  expect(await data.exec(execRequest)).toEqual({ rc: 0, timedOut: false, stdout, stderr: "" });
});

// Kills: leaving the RC trailer in child stderr or dropping child output when decoding exec.
test("returns child stdout and stderr without the exec trailer", async () => {
  const { exchange } = scripted(() => reply("output\n", "child\n" + successTrailer));
  const data = await createExchangeConnect(exchange)(grant());
  expect(await data.exec(execRequest)).toEqual({
    rc: 0,
    timedOut: false,
    stdout: "output\n",
    stderr: "child\n",
  });
});

// Kills: a client that requires the five-field trailer, leaves phase timings in child stderr,
// or lets them change the decoded rc or timeout verdict.
test("decodes an exec trailer that carries phase timings like one without", async () => {
  const phased = "@@SANDBOX-RC 0 0.010 0.000 128 request=0.001,spawn=0.002,run=0.008@@\n";
  const { exchange } = scripted(() => reply("output\n", "child\n" + phased));
  const data = await createExchangeConnect(exchange)(grant());
  expect(await data.exec(execRequest)).toEqual({
    rc: 0,
    timedOut: false,
    stdout: "output\n",
    stderr: "child\n",
  });
  const loose = scripted(() => reply("", "@@SANDBOX-RC 0 0.010 0.000 128 run=0,run=0@@\n"));
  const refused = await (
    await createExchangeConnect(loose.exchange)(grant())
  )
    .exec(execRequest)
    .catch(captureError);
  expect(refused).toMatchObject({ reason: "transport" });
});

// Kills: ignoring the exact timeout marker or keeping it in child output.
test("decodes an exec timeout for the request argv and limit", async () => {
  const command: ExecRequest["args"]["argv"] = ["sleep", "30"];
  const { exchange } = scripted(() =>
    reply("", formatTimeoutMarker(command, 2) + "\n@@SANDBOX-RC 124 2.001 0.000 128@@\n", 124),
  );
  const data = await createExchangeConnect(exchange)(grant());
  expect(await data.exec({ ...execRequest, args: { ...execRequest.args, argv: command } })).toEqual(
    {
      rc: 124,
      timedOut: true,
      stdout: "",
      stderr: "",
    },
  );
});

// Kills: omitting either exec stream cap or applying the structured-reply cap to exec.
test.each(["stdout", "stderr"] as const)("rejects exec %s above its cap", async (stream) => {
  const cap = 67536;
  const { exchange } = scripted(() =>
    stream === "stdout"
      ? reply("x".repeat(cap + 1), successTrailer)
      : reply("", "x".repeat(cap - successTrailer.length) + "\n" + successTrailer),
  );
  const data = await createExchangeConnect(exchange)(grant());
  expect(await data.exec(execRequest).catch(captureError)).toMatchObject({ reason: "transport" });
});

// Kills: propagating an untyped exchange failure or replacing a typed DEFER with transport.
test("wraps plain exchange failures and preserves typed ones by identity", async () => {
  const plain = scripted(() => {
    throw new Error("exchange failed");
  });
  const sshError = new DeferError("ssh");
  const typed = scripted(() => {
    throw sshError;
  });
  const plainData = await createExchangeConnect(plain.exchange)(grant());
  const typedData = await createExchangeConnect(typed.exchange)(grant());
  expect(await plainData.hello(helloRequest).catch(captureError)).toMatchObject({
    reason: "transport",
  });
  expect(await typedData.hello(helloRequest).catch(captureError)).toBe(sshError);
});

// Kills: accepting malformed grants or valid acquisition refusals as connections.
test.each([
  [{ ...grant(), ok: false }],
  [{ ok: false, reason: "PoolMemoryExhausted", detail: "busy" }],
])("rejects an invalid exchange grant", async (invalid) => {
  const { exchange, calls } = scripted(() => reply(hello()));
  expect(
    await createExchangeConnect(exchange)(invalid as unknown as ClientGrant).catch(captureError),
  ).toMatchObject({
    reason: "transport",
  });
  expect(calls).toEqual([]);
});

// Kills: treating a framed node error as a generic transport failure.
test("maps a node error to the SSH transport's DEFER reason", async () => {
  const { line, sshExit } = encodeDataPlaneError({
    code: "tool_missing",
    message: "Bun not found",
    sshExit: 69,
  });
  const { exchange } = scripted(() => reply("", line, sshExit));
  const data = await createExchangeConnect(exchange)(grant());
  expect(await data.hello(helloRequest).catch(captureError)).toMatchObject({
    reason: "ToolchainMissing",
  });
});

// Kills: bypassing the sync exchange or substituting a transport failure for the exec trailer's rc.
test("runs the client end to end over the exchange without signal or a lockfile", async () => {
  const responses = new Map<DataPlaneVerb, DataExchangeReply>([
    ["hello", reply(hello(verbs.filter((verb) => verb !== "signal")))],
    ["sync-plan", reply('{"planId":"plan","need":[],"remove":[]}\n')],
    ["sync-apply", reply('{"applied":0,"bytes":1024}\n')],
    ["exec", reply("", "@@SANDBOX-RC 3 0.010 0.000 128@@\n", 3)],
  ]);
  const { exchange, calls } = scripted(({ verb }): DataExchangeReply => {
    const response = responses.get(verb);
    if (response === undefined) throw new Error("unexpected verb");
    return response;
  });
  const base = dependencies();
  const deps = {
    ...base,
    control: { ...base.control, acquire: (): Promise<ClientGrant> => Promise.resolve(grant()) },
    connect: createExchangeConnect(exchange),
  };
  expect(await runClient(argv, deps)).toBe(3);
  expect(calls.map(({ verb }) => verb)).toEqual(["hello", "sync-plan", "sync-apply", "exec"]);
});
