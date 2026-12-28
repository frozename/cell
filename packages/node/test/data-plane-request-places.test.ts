import { decodeDataPlaneError } from "@cell/contract";
import { heapStats } from "bun:jsc";
import { expect, test } from "bun:test";

import type { DataPlaneVerbHandlers } from "../src/index.js";

import { RequestPlace } from "../src/data-plane/request-places.js";
import { RequestPipe } from "../src/data-plane/wire.js";
import {
  encode,
  exchange,
  type ExchangeResult,
  execArgs,
  lease,
  line,
  token,
} from "./data-plane-fixtures.js";

type Request = Parameters<typeof exchange>[0];
type Held = { readonly reply: Promise<ExchangeResult>; readonly end: () => void };

const MiB = 1024 * 1024;
const capacity = "@@SANDBOX-ERR unavailable Request capacity unavailable@@\n";
const hello: Request = { command: "hello", chunks: [encode(line("hello"))] };

const done: DataPlaneVerbHandlers["exec"] = () =>
  Promise.resolve({
    ok: true,
    reply: { rc: 0, secs: 0, cpuS: 0, peakRssKiB: 0, timedOut: false },
    outputLimited: false,
  });
const exec: Request = {
  command: "exec",
  chunks: [encode(line("exec", execArgs))],
  handlers: { exec: done },
};

/** The request, hello or exec, for another lease. */
function on(request: Request, leaseId: string, client = lease.client): Request {
  const execToken = token({ leaseId, client });
  const text =
    request.command === "exec" ? line("exec", execArgs, execToken) : line("hello", {}, execToken);
  return {
    ...request,
    chunks: [encode(text)],
    clientId: client,
    record: { ...lease, id: leaseId, client },
  };
}
const otherLease = (request: Request): Request => on(request, "b".repeat(32));
const otherClient = (request: Request): Request => on(request, "c".repeat(32), "client-b");

/** The request with `bytes` of JSON whitespace before its line, in the same chunk. */
function padded(bytes: number, request: Request = exec): Request {
  const [first = new Uint8Array(0), ...rest] = request.chunks;
  const chunk = new Uint8Array(bytes + first.length).fill(32);
  chunk.set(first, bytes);
  return { ...request, chunks: [chunk, ...rest] };
}

/** Starts a request whose input stays open after its chunks until `end` is called. */
async function open(request: Request): Promise<Held> {
  const waiting = Promise.withResolvers<undefined>();
  const eof = Promise.withResolvers<undefined>();
  const reply = exchange({
    ...request,
    eofWhen: eof.promise,
    onPull(count) {
      if (count === request.chunks.length + 1) waiting.resolve(undefined);
    },
  });
  await Promise.race([waiting.promise, reply]);
  return {
    reply,
    end: (): void => {
      eof.resolve(undefined);
    },
  };
}

async function finish(held: readonly Held[]): Promise<number[]> {
  for (const { end } of held) end();
  return (await Promise.all(held.map(({ reply }) => reply))).map(({ sshExit }) => sshExit);
}

function expectRefused(result: ExchangeResult): void {
  expect(result.stderr).toBe(capacity);
  expect(decodeDataPlaneError(result.stderr, result.sshExit)?.code).toBe("unavailable");
  expect(result.stdout).toBe("");
  expect(result.calls.some((call) => /^(?:begin|handle) /.test(call))).toBe(false);
}

function objects(): number {
  Bun.gc(true);
  return heapStats().objectTypeCounts["Object"] ?? 0;
}

// Kills: building or keeping the arguments of a request without a body before its input has ended.
test("an open input holds no parsed arguments", async () => {
  const manifest = Array.from({ length: 50_000 }, (_, index) => ({
    type: "directory",
    path: `d${String(index)}`,
    size: 0,
    mtime: 0,
    mode: 0o755,
  }));
  const request: Request = {
    command: "sync-plan",
    chunks: [encode(line("sync-plan", { manifest }))],
    handlers: {
      structured: (value) =>
        Promise.resolve({
          ok: true,
          reply: {
            planId: "plan",
            need: [],
            remove: value.verb === "sync-plan" && value.args.manifest.length === 50_000 ? [] : [""],
          },
        }),
    },
  };
  manifest.length = 0;
  const before = objects();
  const held = await open(request);
  try {
    expect(objects() - before).toBeLessThan(10_000);
  } finally {
    expect(await finish([held])).toEqual([0]);
  }
});

interface ReadLine {
  readonly pipe: RequestPipe;
  readonly chunk: WeakRef<ArrayBuffer>;
  readonly end: () => void;
}

/** Reads a header line that fills its chunk; the input then stays open until `end` is called. */
async function readToChunkEnd(): Promise<ReadLine> {
  const bytes = new Uint8Array(MiB).fill(32);
  bytes[bytes.length - 1] = 10;
  let next: Uint8Array | undefined = bytes;
  const eof = Promise.withResolvers<undefined>();
  const pipe = new RequestPipe(
    new ReadableStream<Uint8Array>(
      {
        async pull(controller): Promise<void> {
          if (next === undefined) {
            await eof.promise;
            controller.close();
            return;
          }
          controller.enqueue(next);
          next = undefined;
        },
      },
      { highWaterMark: 0 },
    ),
  );
  expect((await pipe.header(MiB, () => true))?.length).toBe(MiB - 1);
  return {
    pipe,
    chunk: new WeakRef(bytes.buffer),
    end: (): void => {
      eof.resolve(undefined);
    },
  };
}

// Kills: keeping the input chunk, as an empty view of its end does, once the line is read or while
// the end of input is awaited.
test("a line that ends its chunk lets the chunk go before the input ends", async () => {
  const read: ReadLine[] = [];
  for (let index = 0; index < 16; index += 1) read.push(await readToChunkEnd());
  const kept = async (): Promise<number> => {
    await Bun.sleep(0);
    Bun.gc(true);
    return read.filter(({ chunk }) => chunk.deref() !== undefined).length;
  };
  // A chunk or two may still be named by the stack, which the collector scans conservatively.
  expect(await kept()).toBeLessThan(4);
  const ends = read.map(({ pipe }) => pipe.body(0));
  expect(await kept()).toBeLessThan(4);
  for (const { end } of read) end();
  expect((await Promise.all(ends)).every((body) => body?.length === 0)).toBe(true);
});

// Kills: taking a remainder after the line for no remainder at all.
test("trailing bytes after the line are still refused, alone or with the line", async () => {
  const text = line("hello");
  for (const chunks of [[encode(`${text}x`)], [encode(text), encode("x")]]) {
    const result = await exchange({ command: "hello", chunks });
    expect(result.stderr).toBe("@@SANDBOX-ERR reject Invalid request arguments or body@@\n");
  }
});

// Kills: dropping the per-lease limit, counting it across leases, or keeping a place after its request ended.
test("a lease has a limited number of open requests and its client's other leases keep theirs", async () => {
  const limits = { maxRequestsPerLease: 2 };
  const held = [await open({ ...hello, limits }), await open({ ...hello, limits })];
  try {
    expectRefused(await exchange({ ...hello, limits }));
    expect((await exchange({ ...otherLease(hello), limits })).sshExit).toBe(0);
  } finally {
    expect(await finish(held)).toEqual([0, 0]);
  }
  expect((await exchange({ ...hello, limits })).sshExit).toBe(0);
});

// Kills: dropping the per-client limit, reading input before applying it, or counting it across clients.
test("a client has a limited number of open requests and no effect on another client", async () => {
  const limits = { maxRequestsPerClient: 2 };
  const held = [
    await open({ ...hello, limits }),
    await open({ command: "hello", chunks: [encode("{")], limits }),
  ];
  try {
    const refused = await exchange({ ...otherLease(hello), limits });
    expectRefused(refused);
    expect(refused.pulls).toBe(0);
    expect(refused.calls).toEqual([]);
    expect((await exchange({ ...otherClient(hello), limits })).sshExit).toBe(0);
  } finally {
    expect(await finish(held)).toEqual([0, 65]);
  }
  expect((await exchange({ ...hello, limits })).sshExit).toBe(0);
});

// Kills: leaving a header uncounted until its line is complete, sharing the budget between clients, or refusing small requests with it.
test("a client's header bytes are bounded while they arrive", async () => {
  const limits = { headerBudgetPerClientBytes: 4 * MiB };
  const partial: Request = { command: "exec", chunks: [new Uint8Array(3 * MiB).fill(32)], limits };
  const held = await open(partial);
  try {
    const refused = await exchange({ ...padded(1.5 * MiB), limits });
    expectRefused(refused);
    expect(refused.pulls).toBe(1);
    expect((await exchange({ ...hello, limits })).sshExit).toBe(0);
    const other = padded(1.5 * MiB, otherClient(exec));
    expect((await exchange({ ...other, limits })).sshExit).toBe(0);
  } finally {
    expect(await finish([held])).toEqual([65]);
  }
  expect((await exchange({ ...padded(1.5 * MiB), limits })).sshExit).toBe(0);
});

// Kills: letting one lease hold its client's whole header budget.
test("one lease may hold half of its client's header bytes", async () => {
  const limits = { headerBudgetPerClientBytes: 4 * MiB };
  const large = padded(1.5 * MiB);
  const held = await open({ ...large, limits });
  try {
    expectRefused(await exchange({ ...large, limits }));
    const sibling = padded(1.5 * MiB, otherLease(exec));
    expect((await exchange({ ...sibling, limits })).sshExit).toBe(0);
  } finally {
    expect(await finish([held])).toEqual([0]);
  }
});

// Kills: counting a running command against its lease's open requests, or forgetting its header.
test("a running command leaves its place and keeps its header counted", async () => {
  const limits = { maxRequestsPerLease: 1, headerBudgetPerClientBytes: 4 * MiB };
  const entered = Promise.withResolvers<undefined>();
  const proceed = Promise.withResolvers<undefined>();
  const handlers: Partial<DataPlaneVerbHandlers> = {
    async exec() {
      entered.resolve(undefined);
      await proceed.promise;
      return {
        ok: true,
        reply: { rc: 0, secs: 0, cpuS: 0, peakRssKiB: 0, timedOut: false },
        outputLimited: false,
      };
    },
  };
  const running = exchange({ ...padded(1.5 * MiB), handlers, limits });
  await Promise.race([entered.promise, running]);
  try {
    expect((await exchange({ ...hello, limits })).sshExit).toBe(0);
    expectRefused(await exchange({ ...padded(1.5 * MiB), limits }));
  } finally {
    proceed.resolve(undefined);
    expect((await running).sshExit).toBe(0);
  }
  expect((await exchange({ ...padded(1.5 * MiB), limits })).sshExit).toBe(0);
});

// Kills: giving up the place of an operation that others of its lease can join without bound.
test("a request that shares the workspace keeps its place while it runs", async () => {
  const limits = { maxRequestsPerLease: 1 };
  const entered = Promise.withResolvers<undefined>();
  const proceed = Promise.withResolvers<undefined>();
  const signal: Request = {
    command: "signal",
    chunks: [encode(line("signal", { execId: "invocation-a", sig: "SIGTERM" }))],
    limits,
  };
  const running = exchange({
    ...signal,
    handlers: {
      async signal() {
        entered.resolve(undefined);
        await proceed.promise;
        return { ok: true, reply: { signalled: true } };
      },
    },
  });
  await Promise.race([entered.promise, running]);
  try {
    expectRefused(await exchange(signal));
  } finally {
    proceed.resolve(undefined);
    expect((await running).sshExit).toBe(0);
  }
});

// Kills: counting the header of a request that waits for its body.
test("a request that waits for its body counts no header", async () => {
  const limits = { headerBudgetPerClientBytes: 2 * MiB };
  const apply: Request = {
    command: "sync-apply",
    chunks: [encode(line("sync-apply", { planId: "plan", bytes: 1024 }))],
  };
  const held = await open({ ...padded(63 * 1024, apply), limits });
  try {
    expect((await exchange({ ...padded(MiB - 1024), limits })).sshExit).toBe(0);
  } finally {
    expect(await finish([held])).toEqual([65]);
  }
});

// Kills: leaking a place on any refusal or failure, which would close the client out for good.
test("every outcome gives its place back", async () => {
  const limits = {
    maxRequestsPerClient: 1,
    maxRequestsPerLease: 1,
    headerBudgetPerClientBytes: MiB,
  };
  const outcomes: readonly Request[] = [
    { command: "hello", chunks: [encode("{}\n")] },
    { command: "hello", chunks: [encode("{")], readDeadlineMs: 10, eofAfterMs: 1_000 },
    { ...hello, record: null },
    { command: "hello", chunks: [encode(`${line("hello")}x`)] },
    { command: "probe", chunks: [encode(line("probe", { bun: 1 }))] },
    { ...exec, busy: true },
    { ...exec, handlers: { exec: () => Promise.reject(new Error("Handler failed")) } },
    { ...padded(2 * MiB) },
    { ...padded(300 * 1024) },
  ];
  for (const request of outcomes) {
    await exchange({ ...request, limits });
    expect((await exchange({ ...hello, limits })).sshExit).toBe(0);
    expect((await exchange({ ...padded(200 * 1024), limits })).sshExit).toBe(0);
  }
});

// Kills: letting a request that already left its place remove the record of a later one.
test("a request that ends late leaves the counts of later ones alone", () => {
  const limits = { maxRequestsPerClient: 1, maxRequestsPerLease: 1 };
  const places: RequestPlace[] = [];
  const place = (): RequestPlace | undefined => {
    const opened = RequestPlace.open("late-client", limits);
    if (opened !== undefined) places.push(opened);
    return opened;
  };
  const running = place();
  expect(running?.bind("lease")).toBe(true);
  running?.leave();
  const second = place();
  expect(second?.bind("lease")).toBe(true);
  second?.release();
  const third = place();
  expect(third?.bind("lease")).toBe(true);
  running?.release();
  expect(place()).toBeUndefined();
  third?.release();
  const last = place();
  expect(last?.bind("lease")).toBe(true);
  last?.release();
});

// Kills: moving any default limit, or a default header share below one maximal header.
test("the defaults serve a full-size header per lease and refuse the request past each limit", () => {
  const opened = (client: string): RequestPlace | undefined => RequestPlace.open(client, {});
  const all = Array.from({ length: 128 }, () => opened("defaults"));
  expect(all.every((place) => place !== undefined)).toBe(true);
  expect(opened("defaults")).toBeUndefined();
  const bound = all.slice(0, 9).map((place) => place?.bind("lease-a"));
  expect(bound).toEqual([...new Array<boolean>(8).fill(true), false]);
  const large = all.slice(0, 9).map((place) => place?.holdHeader(16 * MiB));
  expect(large).toEqual([...new Array<boolean>(8).fill(true), false]);
  expect(all[10]?.holdHeader(64 * 1024)).toBe(true);
  for (const place of all) place?.release();
  const next = opened("defaults");
  expect(next?.holdHeader(16 * MiB) === true && next.bind("lease-a")).toBe(true);
  next?.release();
});
