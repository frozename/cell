import { expect, test } from "bun:test";

import {
  encode,
  exchange,
  execArgs,
  lease,
  line,
  prepareArgs,
  token,
} from "./data-plane-fixtures.js";

const execReply = {
  ok: true,
  reply: { rc: 0, secs: 0, cpuS: 0, peakRssKiB: 0, timedOut: false },
  outputLimited: false,
} as const;

const exec = { command: "exec", chunks: [encode(line("exec", execArgs))] };
const tar = new Uint8Array(1024);

function successfulExec(): Promise<typeof execReply> {
  return Promise.resolve(execReply);
}

function apply(body: Uint8Array, execToken?: string): Parameters<typeof exchange>[0] {
  return {
    command: "sync-apply",
    chunks: [encode(line("sync-apply", { planId: "plan", bytes: body.length }, execToken)), body],
  };
}

function expectRefusal(result: Awaited<ReturnType<typeof exchange>>, code: string): void {
  expect(result.stderr).toStartWith(`@@SANDBOX-ERR ${code} `);
  expect(result.stdout).toBe("");
  expect(result.calls.some((call) => call.startsWith("handle "))).toBe(false);
}

function expectStage6Refusal(result: Awaited<ReturnType<typeof exchange>>, code: string): void {
  expectRefusal(result, code);
  expect(result.calls.some((call) => call.startsWith("begin "))).toBe(false);
}

// Kills: reading another lease's body past the node-wide byte budget or releasing bytes while the handler still uses them.
test("the sync body budget is shared across leases through operation completion", async () => {
  const entered = Promise.withResolvers<undefined>();
  const proceed = Promise.withResolvers<undefined>();
  const otherId = "b".repeat(32);
  const request = {
    ...apply(tar, token({ leaseId: otherId })),
    record: { ...lease, id: otherId },
    bodyBudgetBytes: tar.length,
  };
  const held = exchange({
    ...apply(tar),
    bodyBudgetBytes: tar.length,
    handlers: {
      async structured() {
        entered.resolve(undefined);
        await proceed.promise;
        return { ok: true, reply: { applied: 0, bytes: tar.length } };
      },
    },
  });
  try {
    await Promise.race([entered.promise, held]);
    const refused = await exchange(request);
    expectStage6Refusal(refused, "unavailable");
    expect(refused.pulls).toBe(1);
  } finally {
    proceed.resolve(undefined);
    expect((await held).sshExit).toBe(0);
  }
  const next = await exchange(request);
  expect(next.calls).toContain("handle sync-apply");
});

// Kills: letting two sync-apply requests for the same lease read bodies concurrently when bytes remain.
test("a lease cannot hold two in-flight sync bodies", async () => {
  const reading = Promise.withResolvers<undefined>();
  const request = { ...apply(tar), bodyBudgetBytes: 2 * tar.length };
  const held = exchange({
    ...request,
    chunks: request.chunks.slice(0, 1),
    onPull(count) {
      if (count === 2) reading.resolve(undefined);
    },
    eofAfterMs: 300,
  });
  await Promise.race([reading.promise, held]);
  const refused = await exchange(request);
  expectStage6Refusal(refused, "unavailable");
  expect(refused.pulls).toBe(1);
  expectStage6Refusal(await held, "reject");
  expect((await exchange(request)).calls).toContain("handle sync-apply");
});

// Kills: waiting for a stalled header or failing to cancel its reader on timeout.
test("header deadline cancels the reader and rejects before authorization", async () => {
  let cancelled = false;
  const result = await exchange({
    command: "hello",
    chunks: [encode("{")],
    readDeadlineMs: 20,
    eofAfterMs: 250,
    onCancel() {
      cancelled = true;
    },
  });
  expectStage6Refusal(result, "reject");
  expect(result.calls).toEqual([]);
  expect(cancelled).toBe(true);
});

// Kills: timing only body payload rather than EOF, retaining timed-out reservations, or treating a body deadline as malformed input.
test("body deadline includes EOF, cancels the reader and returns unavailable", async () => {
  let cancelled = false;
  const request = { ...apply(tar), bodyBudgetBytes: tar.length };
  const result = await exchange({
    ...request,
    readDeadlineMs: 20,
    eofAfterMs: 250,
    onCancel() {
      cancelled = true;
    },
  });
  expectStage6Refusal(result, "unavailable");
  expect(result.pulls).toBe(3);
  expect(cancelled).toBe(true);
  expect((await exchange(request)).calls).toContain("handle sync-apply");
});

// Kills: letting a client holding a reservation reserve past its per-client share and leave no budget for another client.
test("one client's stalled bodies leave budget for another client", async () => {
  const reading = Promise.withResolvers<undefined>();
  const secondReading = Promise.withResolvers<undefined>();
  const secondId = "b".repeat(32);
  const thirdId = "c".repeat(32);
  const stalled = {
    command: "sync-apply",
    chunks: [encode(line("sync-apply", { planId: "plan", bytes: tar.length }))],
    bodyBudgetBytes: 2 * tar.length,
    bodyBudgetPerClientBytes: tar.length,
    readDeadlineMs: 5_000,
    eofAfterMs: 300,
  };
  const held = exchange({
    ...stalled,
    onPull(count) {
      if (count === 2) reading.resolve(undefined);
    },
  });
  await Promise.race([reading.promise, held]);
  const second = exchange({
    ...stalled,
    chunks: [
      encode(
        line("sync-apply", { planId: "plan", bytes: tar.length }, token({ leaseId: secondId })),
      ),
    ],
    record: { ...lease, id: secondId },
    onPull(count) {
      if (count === 2) secondReading.resolve(undefined);
    },
  });
  await Promise.race([secondReading.promise, second]);
  const [served, refused, stalledResult] = await Promise.all([
    exchange({
      ...apply(tar, token({ leaseId: thirdId, client: "client-b" })),
      clientId: "client-b",
      record: { ...lease, id: thirdId, client: "client-b" },
      bodyBudgetBytes: 2 * tar.length,
      handlers: {
        structured: () => Promise.resolve({ ok: true, reply: { applied: 0, bytes: tar.length } }),
      },
    }),
    second,
    held,
  ]);
  expect(served.sshExit).toBe(0);
  expect(served.calls).toContain("handle sync-apply");
  expectStage6Refusal(refused, "unavailable");
  expect(refused.pulls).toBe(1);
  expectStage6Refusal(stalledResult, "reject");
});

// Kills: a default per-client share below what one maximal upload needs, which would refuse a legitimate single body.
test("a client's single body may still use the whole remaining budget", async () => {
  const result = await exchange({
    ...apply(tar),
    bodyBudgetBytes: tar.length,
    handlers: {
      structured: () => Promise.resolve({ ok: true, reply: { applied: 0, bytes: tar.length } }),
    },
  });
  expect(result.sshExit).toBe(0);
  expect(result.calls).toContain("handle sync-apply");
});

// Kills: a body that sends nothing below the rate floor waiting for EOF or the read deadline, or keeping its reservation.
test("a stalled body below the minimum rate is cut off and releases its reservation", async () => {
  let cancelled = false;
  const started = performance.now();
  const request = {
    command: "sync-apply",
    chunks: [encode(line("sync-apply", { planId: "plan", bytes: tar.length }))],
    bodyBudgetBytes: tar.length,
    readDeadlineMs: 5_000,
    bodyRateGraceMs: 50,
    bodyMinBytesPerSecond: 1024 * 1024,
  };
  const result = await exchange({
    ...request,
    eofAfterMs: 2_000,
    onCancel() {
      cancelled = true;
    },
  });
  expectStage6Refusal(result, "unavailable");
  expect(performance.now() - started).toBeLessThan(1_500);
  expect(cancelled).toBe(true);
  const probe = await exchange({ ...apply(tar), bodyBudgetBytes: tar.length });
  expect(probe.calls).toContain("handle sync-apply");
});

// Kills: not counting header-pending bytes as received, or enforcing the rate floor during the grace period.
test("a prompt body under a zero rate grace still succeeds", async () => {
  const header = encode(line("sync-apply", { planId: "plan", bytes: tar.length }));
  const chunk = new Uint8Array(header.length + tar.length);
  chunk.set(header);
  chunk.set(tar, header.length);
  const result = await exchange({
    command: "sync-apply",
    chunks: [chunk],
    bodyRateGraceMs: 0,
    handlers: {
      structured: () => Promise.resolve({ ok: true, reply: { applied: 0, bytes: tar.length } }),
    },
  });
  expect(result.sshExit).toBe(0);
  expect(result.calls).toContain("handle sync-apply");
});

// Kills: omitting execId at admission, forgetting it on finish, or checking reuse before readiness.
test("exec IDs cannot be reused within a lease after completion", async () => {
  const execIds = new Map<string, Set<string>>();
  const request = { ...exec, execIds, handlers: { exec: successfulExec } };
  const first = await exchange(request);
  expect(first.sshExit).toBe(0);
  expect(first.calls).toContain("handle exec");
  expectRefusal(await exchange({ ...request, busy: true }), "unavailable");
  expectRefusal(await exchange(request), "reject");
  expectRefusal(
    await exchange({ ...request, command: "run", chunks: [encode(line("run", execArgs))] }),
    "reject",
  );
  const otherId = "b".repeat(32);
  expect(
    (
      await exchange({
        ...request,
        chunks: [encode(line("exec", execArgs, token({ leaseId: otherId })))],
        record: { ...lease, id: otherId },
      })
    ).sshExit,
  ).toBe(0);
});

// Kills: A quota-recheck deletion allows execution under a grant reduced after argument validation.
test("admission rechecks reduced limits before calling a handler", async () => {
  const result = await exchange({
    ...exec,
    admissionRecord: { ...lease, limits: { ...lease.limits, outputMaxBytes: 1 } },
  });
  expect(result.calls).toContain("begin true true");
  expectRefusal(result, "quota");
});

// Kills: B impl-recheck deletion allows a verb disabled after argument validation.
test("admission rechecks implementation before calling a handler", async () => {
  const result = await exchange({
    command: "prepare",
    chunks: [encode(line("prepare", prepareArgs))],
    admissionRecord: { ...lease, implementedVerbs: ["hello"] },
  });
  expect(result.calls).toContain("begin true true");
  expectRefusal(result, "unavailable");
});

// Kills: C finish-true marks failed, aborted or thrown handlers as successful.
test.each([
  ["success", 0, true],
  ["failure", 65, false],
  ["abort", 65, false],
  ["throw", 69, false],
] as const)(
  "finish records the success flag for handler outcome %s",
  async (outcome, exit, success) => {
    const controller = new AbortController();
    const recorded: boolean[] = [];
    const result = await exchange({
      ...exec,
      begin: () => ({
        ok: true,
        signal: controller.signal,
        finish(ok: boolean): undefined {
          recorded.push(ok);
          return undefined;
        },
      }),
      handlers: {
        exec() {
          if (outcome === "abort") controller.abort();
          if (outcome === "throw") throw new Error("Handler failed");
          if (outcome === "failure")
            return Promise.resolve({
              ok: false,
              error: { code: "reject", sshExit: 65, message: "Policy refused" },
              outputLimited: false,
            });
          return Promise.resolve(execReply);
        },
      },
    });
    expect(result.calls).toContain("handle exec");
    expect(result.sshExit).toBe(exit);
    expect(recorded).toEqual([success]);
  },
);

// Kills: D abort-guard deletion calls a handler after begin returns an aborted signal.
test("an already-aborted activity never reaches the handler", async () => {
  const result = await exchange({
    ...exec,
    begin: () => ({ ok: true, signal: AbortSignal.abort(), finish: (): undefined => undefined }),
  });
  expectRefusal(result, "lease_invalid");
});

// Kills: E abort-fallback deletion publishes an RC trailer if finish returns no terminal code.
test("an abort during finish overrides a successful handler result", async () => {
  const controller = new AbortController();
  const result = await exchange({
    ...exec,
    handlers: { exec: successfulExec },
    begin: () => ({
      ok: true,
      signal: controller.signal,
      finish(): undefined {
        controller.abort();
        return undefined;
      },
    }),
  });
  expect(result.calls).toContain("handle exec");
  expect(result.stderr).toBe("@@SANDBOX-ERR lease_invalid Invalid lease@@\n");
  expect(result.sshExit).toBe(65);
});

// Kills: G manifest-quota deletion defers a manifest byte overage until workspace admission.
test("sync-plan checks manifest file bytes before admission", async () => {
  const manifest = [
    {
      path: "file",
      type: "file",
      size: 1025,
      mode: 0o644,
      mtime: 0,
      sha256: "a".repeat(64),
    },
  ];
  const result = await exchange({
    command: "sync-plan",
    chunks: [encode(line("sync-plan", { manifest }))],
    record: { ...lease, transferMaxBytes: 1024 },
  });
  expectStage6Refusal(result, "quota");
});

function tarHeader(type: "0" | "x", size: number): Uint8Array {
  const block = new Uint8Array(512);
  block.set(encode("file"));
  block.set(encode("0000644\0"), 100);
  block.set(encode("0000000\0"), 108);
  block.set(encode("0000000\0"), 116);
  block.set(encode(size.toString(8).padStart(11, "0") + "\0"), 124);
  block.set(encode("00000000000\0"), 136);
  block.fill(32, 148, 156);
  block.set(encode(type), 156);
  block.set(encode("ustar\0" + "00"), 257);
  const checksum = block.reduce((sum, byte) => sum + byte, 0);
  block.set(encode(checksum.toString(8).padStart(6, "0") + "\0 "), 148);
  return block;
}

// Kills: H expanded-quota deletion defers a decoded entry overage after the cap changes during body reception.
test("sync-apply checks decoded bytes against the observed transfer cap", async () => {
  const body = new Uint8Array(2048);
  body.set(tarHeader("0", 2));
  // With a fixed cap the wire size already bounds the expanded size of an uncompressed tar.
  let cap = body.length;
  const result = await exchange({
    ...apply(body),
    record: {
      ...lease,
      get transferMaxBytes() {
        return cap;
      },
    },
    onPull(count) {
      if (count === 2) cap = 1;
    },
  });
  expectStage6Refusal(result, "quota");
});

// Kills: I syncquota-map deletion treats a reader quota as an unexpected operation failure.
test("sync-apply classifies the archive reader's metadata quota before admission", async () => {
  const result = await exchange(apply(tarHeader("x", 1024 * 1024 + 1)));
  expectStage6Refusal(result, "quota");
});

// Kills: L lease-transfer-cap replacement accepts a body above the lease cap but below the protocol maximum.
test("sync-apply checks the lease byte cap before pulling the body", async () => {
  const result = await exchange({ ...apply(tar), record: { ...lease, transferMaxBytes: 512 } });
  expectStage6Refusal(result, "quota");
  expect(result.pulls).toBe(1);
});

// Kills: formatting signed zero as a negative seconds value or rejecting sub-millisecond negative drift.
test("the RC trailer emits unsigned zero for negative values that round to zero", async () => {
  const result = await exchange({
    ...exec,
    handlers: {
      exec: () =>
        Promise.resolve({
          ...execReply,
          reply: { ...execReply.reply, secs: -0, cpuS: -0.0001 },
        }),
    },
  });
  expect(result.sshExit).toBe(0);
  expect(result.stderr).toBe("@@SANDBOX-RC 0 0 0 0@@\n");
});
