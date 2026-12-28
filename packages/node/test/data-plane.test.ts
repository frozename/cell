import { type DataPlaneErrorCode, decodeDataPlaneError } from "@cell/contract";
import { TarArchiveReader } from "@cell/executor";
import { expect, test } from "bun:test";

import type { DataPlaneVerbHandlers } from "../src/index.js";

import {
  claims,
  encode,
  exchange,
  execArgs,
  lease,
  line,
  prepareArgs,
  token,
} from "./data-plane-fixtures.js";

const failures = [
  ["reject", "Invalid request header"],
  ["lease_invalid", "Invalid lease"],
  ["preempted", "Lease preempted"],
  ["reject", "Verb not granted"],
  ["unavailable", "Verb not implemented"],
  ["reject", "Invalid request arguments or body"],
  ["unavailable", "Workspace unavailable"],
  ["reject", "Policy refused"],
] as const;

const pairs = failures.flatMap(([code, message], earlier) =>
  failures
    .slice(earlier + 1)
    .map((_, offset) => ({ code, message, earlier, later: earlier + offset + 1 })),
);

// Kills: reordering any two §4.7 stages, reading the body before implementation checks, or routing a failed request.
test.each(pairs)(
  "stage $earlier precedes stage $later",
  async ({ code, message, earlier, later }) => {
    const stages = new Set([earlier, later]);
    const result = await exchange({
      command: stages.has(0) ? "prepare client-a" : "prepare",
      chunks: [encode(line("prepare", stages.has(5) ? null : prepareArgs))],
      now: stages.has(1) ? claims.exp : claims.iat,
      record: {
        ...lease,
        state: stages.has(2) ? "preempted" : "active",
        liveVerbs: stages.has(3) ? ["probe"] : lease.liveVerbs,
        implementedVerbs: stages.has(4) ? [] : lease.implementedVerbs,
      },
      ready: !stages.has(6),
    });
    const status = code === "unavailable" || code === "preempted" ? 69 : 65;
    expect(result.sshExit).toBe(status);
    expect(result.stderr).toBe(`@@SANDBOX-ERR ${code} ${message}@@\n`);
    expect(result.stdout).toBe("");
    expect(result.calls).not.toContain("handle prepare");
    if (earlier <= 4) expect(result.pulls).toBeLessThanOrEqual(1);
  },
);

function codeOf(result: Awaited<ReturnType<typeof exchange>>): DataPlaneErrorCode | undefined {
  return decodeDataPlaneError(result.stderr, result.sshExit)?.code;
}

// Kills: calling injected dependencies before rejecting oversized, invalid UTF-8, incomplete, duplicate or unknown headers.
test("malformed outer headers never look up a lease", async () => {
  const duplicate = line("hello").replace('"verb":', '"v\\u0065rb":"probe","verb":');
  const unknown = line("hello").replace('"args":', '"clientId":"client-a","args":');
  for (const header of [
    encode(duplicate),
    encode(unknown),
    encode("{}\n"),
    encode(line("hello").slice(0, -1)),
    Uint8Array.of(0xff, 10),
    new Uint8Array(16 * 1024 * 1024 + 1).fill(32),
    encode(line("version")),
    encode(`\ufeff${line("hello")}`),
  ]) {
    const result = await exchange({ command: "hello", chunks: [header] });
    expect(codeOf(result)).toBe("reject");
    expect(result.calls).toEqual([]);
  }
});

// Kills: using token claims or the lease owner as the authenticated SSH identity, or accepting an absent or different binding.
test("the verified token is bound to node, lease and both client identities", async () => {
  const chunks = [encode(line("hello"))];
  for (const overrides of [
    { record: null },
    { record: { ...lease, id: "b".repeat(32) } },
    { clientId: "client-b" },
    { record: { ...lease, client: "client-b" } },
    { record: { ...lease, state: "released" } },
    { record: { ...lease, state: "expired" } },
    { node: "node-b" },
    { record: { ...lease, node: "node-b" } },
    { node: "node-b", record: { ...lease, node: "node-b" } },
  ] as const) {
    const result = await exchange({ command: "hello", chunks, ...overrides });
    expect(result.stderr).toBe("@@SANDBOX-ERR lease_invalid Invalid lease@@\n");
    expect(result.pulls).toBe(1);
    expect(result.calls.join(" ")).not.toContain("begin");
  }
});

// Kills: resolving an unverified lease identifier or consulting the maintenance grant for an invalid token.
test("a bad MAC never looks up a lease or checks a maintenance grant", async () => {
  const valid = token();
  const bad = `${valid.slice(0, -1)}${valid.endsWith("A") ? "E" : "A"}`;
  const result = await exchange({ command: "gc", chunks: [encode(line("gc", {}, bad))] });
  expect(codeOf(result)).toBe("lease_invalid");
  expect(result.calls).toEqual(["clock"]);
  expect(result.pulls).toBe(1);
});

// Kills: ignoring a signed or live grant, conflating the maintenance grant with a verb grant, or reading arguments for unsupported verbs.
test("signed, live and maintenance grants precede implementation and arguments", async () => {
  const gc = [encode(line("gc"))];
  for (const result of [
    await exchange({ command: "gc", chunks: gc }),
    await exchange({
      command: "gc",
      chunks: gc,
      maintenance: true,
      record: { ...lease, liveVerbs: ["probe"] },
    }),
    await exchange({
      command: "gc",
      chunks: [encode(line("gc", {}, token({ verbs: ["probe"] })))],
      maintenance: true,
    }),
  ])
    expect(codeOf(result)).toBe("reject");
  for (const verb of ["attach", "sync-out", "fs"] as const) {
    const kind = verb === "sync-out" ? "terminal" : "check";
    const supportedGrant = verb !== "attach" && verb !== "fs";
    const signed = token({ kind, verbs: [supportedGrant ? verb : "probe"] });
    const args = [encode(line(verb, null, signed)), encode("unread")];
    const record = { ...lease, kind, liveVerbs: [verb], implementedVerbs: [verb] };
    const result = await exchange({ command: verb, chunks: args, record });
    expect(codeOf(result)).toBe(supportedGrant ? "unavailable" : "reject");
    expect(result.pulls).toBe(1);
    expect(
      codeOf(
        await exchange({ command: verb, chunks: args, record: { ...record, state: "preempted" } }),
      ),
    ).toBe("preempted");
  }
});

// Kills: treating nested duplicate args as an outer-header failure, ignoring EOF, or classifying a granted-limit overage as malformed.
test("stage 6 validates nested keys, EOF and quotas before readiness", async () => {
  const duplicate = line("probe", { bun: "1.4.3" }).replace('"bun":', '"b\\u0075n":"1.4.2","bun":');
  const bad = [
    { command: "probe", chunks: [encode(duplicate)] },
    { command: "hello", chunks: [encode(line("hello") + "trailing")] },
    {
      command: "sync-apply",
      chunks: [encode(line("sync-apply", { bytes: 3, planId: "plan" }) + "ab")],
    },
    { command: "exec", chunks: [encode(line("exec", { ...execArgs, stdin: "eB==" }))] },
  ];
  for (const input of bad) {
    expect(codeOf(await exchange({ ...input, ready: false }))).toBe("reject");
    expect(codeOf(await exchange({ ...input, clientId: "client-b" }))).toBe("lease_invalid");
  }
  for (const [command, args] of [
    ["run", { ...execArgs, timeoutS: 6 }],
    ["run", { ...execArgs, outputMaxBytes: 1025 }],
    ["exec", { ...execArgs, stdin: Buffer.alloc(1048577).toString("base64") }],
    ["sync-apply", { bytes: 536870913, planId: "plan" }],
  ] as const) {
    const result = await exchange({ command, chunks: [encode(line(command, args))], busy: true });
    expect(codeOf(result)).toBe("quota");
    expect(result.calls.join(" ")).not.toContain("begin");
  }
});

// Kills: advertising unsigned, unimplemented or unpaired verbs, blocking discovery on workspace activity, or ignoring probe policy.
test("discovery returns verified metadata and never requires exclusive ready workspace access", async () => {
  const record = { ...lease, liveVerbs: ["hello", "version", "exec", "probe", "signal"] as const };
  const expected = {
    contract: "v1",
    protocol: 3,
    flavour: lease.flavour,
    root: lease.root,
    toolchains: lease.toolchains,
    verbs: ["hello", "version", "probe", "signal"],
  };
  for (const command of ["hello", "version"] as const) {
    const header = encode(line(command));
    const result = await exchange({
      command,
      record,
      chunks: [header.subarray(0, 17), header.subarray(17)],
      ready: false,
      busy: true,
    });
    expect(result).toMatchObject({ sshExit: 0, stderr: "" });
    expect(JSON.parse(result.stdout)).toEqual(expected);
    expect(result.stdout.endsWith("\n")).toBe(true);
    expect(result.calls).toContain("begin false false");
  }
  const probe = (bun: string, canServe: boolean): ReturnType<typeof exchange> =>
    exchange({
      command: "probe",
      chunks: [encode(line("probe", { bun }))],
      record: { ...record, canServe },
      busy: true,
    });
  expect(codeOf(await probe("1.4.2", true))).toBe("tool_missing");
  expect(codeOf(await probe("1.4.3", false))).toBe("unavailable");
  expect((await probe("1.4.3", true)).stdout).toBe(
    `${JSON.stringify({ flavour: lease.flavour, toolchains: lease.toolchains })}\n`,
  );
});

// Kills: publishing successful results after lease termination, passing tokens to handlers, or allowing late output after the ERR.
test("a terminal lease overrides the handler completion and seals streamed output", async () => {
  const controller = new AbortController();
  let late: (() => void) | undefined;
  const result = await exchange({
    command: "exec",
    chunks: [encode(line("exec", { ...execArgs, stdin: "eA==" }))],
    begin: () => ({ ok: true, signal: controller.signal, finish: (): "preempted" => "preempted" }),
    handlers: {
      exec(request, context): ReturnType<DataPlaneVerbHandlers["exec"]> {
        expect(request).not.toHaveProperty("execToken");
        expect(request.args.stdin).toEqual(Uint8Array.of(120));
        context.stderr(encode("prior output"));
        late = (): void => {
          context.stderr(encode("late output"));
        };
        controller.abort();
        expect(context.signal.aborted).toBe(true);
        return Promise.resolve({
          ok: true,
          reply: { rc: 0, secs: 0, cpuS: 0, peakRssKiB: 0, timedOut: false },
          outputLimited: true,
        });
      },
    },
  });
  late?.();
  expect(result.stderr).toBe(
    "prior output\n@@SANDBOX-OUTPUT-LIMIT@@\n@@SANDBOX-ERR preempted Lease preempted@@\n",
  );
  expect(codeOf(result)).toBe("preempted");
  expect(result.stdout).toBe("");
});

// Kills: dropping the output-limit line when exec fails with outputLimited, emitting it after the ERR, or emitting more than one ERR.
test("a failed exec with capped output frames child output, the limit line, then one ERR", async () => {
  const result = await exchange({
    command: "exec",
    chunks: [encode(line("exec", execArgs))],
    handlers: {
      exec(_request, output): ReturnType<DataPlaneVerbHandlers["exec"]> {
        output.stderr(encode("child output"));
        return Promise.resolve({
          ok: false,
          error: { code: "preempted", sshExit: 69, message: "Lease preempted" },
          outputLimited: true,
        });
      },
    },
  });
  expect(result.stderr).toBe(
    "child output\n@@SANDBOX-OUTPUT-LIMIT@@\n@@SANDBOX-ERR preempted Lease preempted@@\n",
  );
  expect(result.stderr.split("@@SANDBOX-ERR").length - 1).toBe(1);
  expect(result.sshExit).toBe(69);
  expect(codeOf(result)).toBe("preempted");
});

// Kills: emitting an RC trailer, dropping child stderr, or changing the operation ERR when the handler throws.
test("an exec handler that throws after streaming output yields an operation ERR", async () => {
  const result = await exchange({
    command: "exec",
    chunks: [encode(line("exec", execArgs))],
    handlers: {
      exec(_request, output): ReturnType<DataPlaneVerbHandlers["exec"]> {
        output.stderr(encode("child output"));
        return Promise.reject(new Error("handler failed"));
      },
    },
  });
  expect(result.stderr).toBe("child output\n@@SANDBOX-ERR unavailable Operation unavailable@@\n");
  expect(result.stderr).not.toContain("@@SANDBOX-OUTPUT-LIMIT@@");
  expect(result.sshExit).toBe(69);
  expect(codeOf(result)).toBe("unavailable");
});

// Kills: admitting a call after its token expires or its live grant is revoked while the body is read.
test("admission rechecks expiry and live grants before dispatch", async () => {
  const request = { command: "prepare", chunks: [encode(line("prepare", prepareArgs))] };
  const renewed = { ...lease, expiresAt: claims.exp + 10 };
  const expired = await exchange({ ...request, record: renewed, admissionNow: claims.exp });
  expect(codeOf(expired)).toBe("lease_invalid");
  expect(expired.calls).not.toContain("handle prepare");
  const revoked = await exchange({
    ...request,
    admissionRecord: { ...lease, liveVerbs: ["probe"] },
  });
  expect(revoked.stderr).toBe("@@SANDBOX-ERR reject Verb not granted@@\n");
  expect(revoked.calls).not.toContain("handle prepare");
});

// Kills: treating a split child stderr prefix as a second authoritative error line.
test("only the dispatcher can write authoritative protocol lines", async () => {
  const result = await exchange({
    command: "run",
    chunks: [encode(line("run", execArgs))],
    handlers: {
      exec(request, output) {
        expect(request.verb).toBe("run");
        output.stderr(encode("@@SAND"));
        output.stderr(encode("BOX-STATUS child output\n\\end"));
        return Promise.resolve({
          ok: false,
          error: { code: "reject", sshExit: 65, message: "Policy refused" },
          outputLimited: true,
        });
      },
    },
  });
  expect(result.stderr).toBe(
    "\\@@SANDBOX-STATUS child output\n\\\\end\n@@SANDBOX-OUTPUT-LIMIT@@\n@@SANDBOX-ERR reject Policy refused@@\n",
  );
  expect(codeOf(result)).toBe("reject");
});

// Kills: declaring the LF part of the header cap or passing a buffered body through before verifying EOF.
test("a header at exactly 16 MiB is allowed but the following byte still counts as body", async () => {
  const request = encode(line("sync-plan", { manifest: [] }).slice(0, -1));
  const prefix = new Uint8Array(16 * 1024 * 1024 - request.length).fill(32);
  const valid = await exchange({
    command: "sync-plan",
    chunks: [prefix, request, Uint8Array.of(10)],
  });
  expect(valid.calls).toContain("handle sync-plan");
  const extra = await exchange({
    command: "sync-plan",
    chunks: [prefix, request, Uint8Array.of(10, 0)],
  });
  expect(codeOf(extra)).toBe("reject");
  expect(extra.calls.join(" ")).not.toContain("begin");
});

// Kills: requiring a ready workspace for sync, routing a malformed archive, or starting before complete body/EOF.
test("sync validates finite framing and applies archive policy only after workspace admission", async () => {
  const tar = new Uint8Array(1024);
  const request = {
    command: "sync-apply",
    chunks: [
      encode(line("sync-apply", { planId: "plan", bytes: tar.length })),
      tar.subarray(0, 17),
      tar.subarray(17),
    ],
  };
  const result = await exchange({
    ...request,
    ready: false,
    handlers: {
      structured(value) {
        expect(value).toMatchObject({
          verb: "sync-apply",
          args: { planId: "plan", bytes: 1024 },
        });
        if (value.verb === "sync-apply") expect(value.archive).toBeInstanceOf(TarArchiveReader);
        return Promise.resolve({ ok: true, reply: { applied: 0, bytes: 1024 } });
      },
    },
  });
  expect(result.stdout).toBe('{"applied":0,"bytes":1024}\n');
  expect(result.sshExit).toBe(0);
  expect(result.calls).toContain("begin false true");
  const malformed = {
    ...request,
    chunks: [encode(line("sync-apply", { planId: "plan", bytes: 1 })), Uint8Array.of(0)],
  };
  expect(codeOf(await exchange(malformed))).toBe("reject");
  expect(codeOf(await exchange({ ...malformed, busy: true }))).toBe("unavailable");
});

// Kills: dropping the GC exception for the caller's workspace, leaking the token, or writing an unchecked structured reply.
test("GC with maintenance permission receives only validated arguments and emits one JSON line", async () => {
  const result = await exchange({
    command: "gc",
    chunks: [encode(line("gc"))],
    maintenance: true,
    ready: false,
    busy: true,
    handlers: {
      structured(request) {
        expect(request).toEqual({ verb: "gc", args: {} });
        return Promise.resolve({ ok: true, reply: { removed: 0, bytes: 0, inodes: 0 } });
      },
    },
  });
  expect(result).toMatchObject({
    sshExit: 0,
    stderr: "",
    stdout: '{"removed":0,"bytes":0,"inodes":0}\n',
  });
});

// Kills: silently dropping an own environment map key before the handler checks its policy.
test("the handler sees every validated environment map entry", async () => {
  const env = Object.fromEntries([["__proto__", "ordinary text"]]);
  const result = await exchange({
    command: "exec",
    chunks: [encode(line("exec", { ...execArgs, env }))],
    handlers: {
      exec(request) {
        expect(Object.entries(request.args.env)).toEqual([["__proto__", "ordinary text"]]);
        return Promise.resolve({
          ok: true,
          reply: { rc: 3, secs: 0.25, cpuS: 0.1, peakRssKiB: 128, timedOut: false },
          outputLimited: false,
        });
      },
    },
  });
  expect(result.sshExit).toBe(3);
  expect(result.stderr).toBe("@@SANDBOX-RC 3 0.25 0.1 128@@\n");
});

// Kills: deriving the timeout marker from rc 124 or moving it away from the RC line.
test.each([false, true])("frames exit 124 with timedOut=%s", async (timedOut) => {
  const result = await exchange({
    command: "exec",
    chunks: [encode(line("exec", { ...execArgs, argv: ["bun", "tools/task"], timeoutS: 5 }))],
    handlers: {
      exec(_request, output): ReturnType<DataPlaneVerbHandlers["exec"]> {
        output.stderr(encode("partial"));
        return Promise.resolve({
          ok: true,
          reply: { rc: 124, secs: 5, cpuS: 0, peakRssKiB: 0, timedOut },
          outputLimited: true,
        });
      },
    },
  });
  const marker = timedOut ? "sandbox-exec: task timed out after 5s\n" : "";
  expect(result.sshExit).toBe(124);
  expect(result.stderr).toBe(
    `partial\n@@SANDBOX-OUTPUT-LIMIT@@\n${marker}@@SANDBOX-RC 124 5 0 0@@\n`,
  );
});

// Kills: writing negative zero or exponent notation into the RC line, or failing on negative or NaN CPU time.
test.each([
  { cpuS: -0, decimal: "0" },
  { cpuS: 1e22, decimal: "10000000000000000000000" },
  { cpuS: -0.0004, decimal: "0" },
  { cpuS: Number.NaN, decimal: "0" },
])("frames CPU usage %j as unsigned decimal seconds", async ({ cpuS, decimal }) => {
  const result = await exchange({
    command: "exec",
    chunks: [encode(line("exec", execArgs))],
    handlers: {
      exec(): ReturnType<DataPlaneVerbHandlers["exec"]> {
        return Promise.resolve({
          ok: true,
          reply: { rc: 0, secs: 0, cpuS, peakRssKiB: 1, timedOut: false },
          outputLimited: false,
        });
      },
    },
  });
  expect(result.sshExit).toBe(0);
  expect(result.stderr).toBe(`@@SANDBOX-RC 0 0 ${decimal} 1@@\n`);
});

// Kills: matching SSH stderr controls per chunk, escaping incomplete prefixes, or applying CLI neutralization.
test.each(["\\", "@@SANDBOX-", "sandbox-exec: "])(
  "frames stderr control %j at every chunk split",
  async (prefix) => {
    const plain = "llamactl sandbox: one\ntesthost-run: two\ntesthost-exec: three\n";
    const result = await exchange({
      command: "exec",
      chunks: [encode(line("exec", execArgs))],
      handlers: {
        exec(_request, output): ReturnType<DataPlaneVerbHandlers["exec"]> {
          output.stderr(encode(plain));
          for (let split = 0; split < prefix.length; split += 1) {
            output.stderr(encode(prefix.slice(0, split)));
            output.stderr(encode(prefix.slice(split)));
            output.stderr(encode("body\n"));
          }
          output.stderr(encode("@@SA"));
          return Promise.resolve({
            ok: true,
            reply: { rc: 0, secs: 0, cpuS: 0, peakRssKiB: 0, timedOut: false },
            outputLimited: true,
          });
        },
      },
    });
    const escaped = `\\${prefix}body\n`.repeat(prefix.length);
    expect(result.sshExit).toBe(0);
    expect(result.stderr).toBe(
      `${plain}${escaped}@@SA\n@@SANDBOX-OUTPUT-LIMIT@@\n@@SANDBOX-RC 0 0 0 0@@\n`,
    );
  },
);
