import { isMoveUnsettled } from "@cell/executor";
import { expect, test } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { kill } from "node:process";

import {
  commandMoveRunner,
  type MoveBounds,
  type MoveExit,
  type MoveHost,
  type MoveRunner,
  runMoveProcess,
} from "#linux-workspace-move-process";
import { WorkspaceRemoval } from "#linux-workspace-removal";

const bounds: MoveBounds = { termGraceMs: 300, confirmMs: 1_000, pollMs: 100 };
const request = { argv: ["/helper", "adopt-tree"], env: {}, timeoutMs: 5_000 };

type Script = {
  /** When the wrapper exits: at once, on a signal, or never. */
  readonly exitOn: "start" | "SIGTERM" | "SIGKILL" | "never";
  /** When the last process of the group is gone; defaults to with the wrapper. */
  readonly groupGoneOn?: "SIGTERM" | "SIGKILL" | "never";
  readonly code?: number;
};

function stream(text = ""): ReadableStream<Uint8Array> {
  return (
    new Response(text).body ??
    new ReadableStream({
      start: (controller): void => {
        controller.close();
      },
    })
  );
}

function fakeHost(script: Script): {
  host: MoveHost;
  signals: string[];
  slept: () => number;
} {
  const signals: string[] = [];
  const exit = Promise.withResolvers<number>();
  let groupAlive = true;
  let slept = 0;
  const end = (signal: "start" | "SIGTERM" | "SIGKILL"): void => {
    if (script.exitOn === signal) exit.resolve(script.code ?? 137);
    if ((script.groupGoneOn ?? script.exitOn) === signal) groupAlive = false;
  };
  const host: MoveHost = {
    spawn: () => {
      end("start");
      return { pid: 42, exited: exit.promise, stdout: stream(), stderr: stream("diag") };
    },
    sendSignal: (pid, signal) => {
      expect(pid).toBe(-42);
      if (signal === 0) {
        if (!groupAlive) throw Object.assign(new Error("no such process"), { code: "ESRCH" });
        return;
      }
      signals.push(signal);
      end(signal);
    },
    sleep: (ms) => {
      slept += ms;
      return Promise.resolve();
    },
  };
  return { host, signals, slept: () => slept };
}

// Kills: signalling or waiting on a helper that exited on its own, or losing
// its exit code and diagnostic.
test("a helper that exits within its deadline is reported as it exited", async () => {
  const { host, signals } = fakeHost({ exitOn: "start", code: 1 });
  expect(await runMoveProcess(request, host, bounds)).toEqual({
    kind: "exited",
    code: 1,
    stdout: new Uint8Array(),
    stderr: new TextEncoder().encode("diag"),
    outputLimitReached: false,
  });
  expect(signals).toEqual([]);
});

// Kills: signalling only the wrapper, or reporting a stopped helper as settled
// before its process group was observed empty.
test.each<[string, Script, readonly string[]]>([
  ["a helper that ignores SIGTERM", { exitOn: "SIGKILL" }, ["SIGTERM", "SIGKILL"]],
  ["a helper that stops on SIGTERM", { exitOn: "SIGTERM" }, ["SIGTERM"]],
  [
    "a wrapper whose unshare child outlives it until SIGKILL",
    { exitOn: "SIGTERM", groupGoneOn: "SIGKILL" },
    ["SIGTERM", "SIGKILL"],
  ],
  [
    "a wrapper that exits while its group still runs",
    { exitOn: "start", groupGoneOn: "SIGTERM" },
    ["SIGTERM"],
  ],
])("%s is stopped by group and confirmed gone", async (_name, script, sent) => {
  const { host, signals } = fakeHost(script);
  expect(await runMoveProcess(request, host, bounds)).toEqual({ kind: "stopped" });
  expect(signals).toEqual([...sent]);
});

// Kills: an unbounded wait for a helper that cannot be killed, or reporting it
// settled so the caller measures while the rename may still land.
test.each<[string, Script]>([
  ["a helper that never exits", { exitOn: "never" }],
  ["a group that never empties", { exitOn: "SIGKILL", groupGoneOn: "never" }],
])("%s stays unconfirmed after a bounded wait", async (_name, script) => {
  const { host, signals, slept } = fakeHost(script);
  expect(await runMoveProcess(request, host, bounds)).toEqual({ kind: "unconfirmed" });
  expect(signals).toEqual(["SIGTERM", "SIGKILL"]);
  expect(slept()).toBe(request.timeoutMs + bounds.termGraceMs + bounds.confirmMs);
});

// Kills: treating a helper that never started as possibly still renaming.
test("a helper that cannot be spawned is a settled failure", async () => {
  const host: MoveHost = {
    spawn: () => {
      throw new Error("spawn failed");
    },
    sendSignal: () => {
      throw new Error("must not signal");
    },
    sleep: () => Promise.resolve(),
  };
  expect(await runMoveProcess(request, host, bounds)).toEqual({ kind: "stopped" });
});

// Kills: killing only the wrapper process, which leaves the helper it started
// running and able to rename after the kill.
test("a timed-out helper's whole process tree is killed", async () => {
  const root = await mkdtemp(join(tmpdir(), "cell-move-group-"));
  try {
    const pidFile = join(root, "helper.pid");
    // The shell stands in for the wrapper and the sleep for the helper it waits on.
    const outcome = await runMoveProcess(
      {
        argv: ["/bin/sh", "-c", 'sleep 30 & echo $! > "$0"; wait', pidFile],
        env: {},
        timeoutMs: 500,
      },
      undefined,
      { termGraceMs: 500, confirmMs: 3_000, pollMs: 50 },
    );
    expect(outcome).toEqual({ kind: "stopped" });
    const helper = Number((await readFile(pidFile, "utf8")).trim());
    expect(Number.isSafeInteger(helper) && helper > 0).toBe(true);
    expect(() => kill(helper, 0)).toThrow();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

// Kills: mapping a confirmed stop to an unsettled outcome (which delays GC for
// nothing) or an unconfirmed one to a settled failure the caller may measure.
test("only an unconfirmed helper makes a move unsettled", async () => {
  let outcome: MoveExit = { kind: "stopped" };
  const runMove: MoveRunner = () => Promise.resolve(outcome);
  const removal = new WorkspaceRemoval(
    "/",
    { argv: (_kind, action, args): string[] => ["/helper", action, ...args] },
    (argv) => ({ argv, env: {} }),
    () => Promise.reject(new Error("tree moves must not use the plain runner")),
    60_000,
    runMove,
  );
  const unsettled = async (move: Promise<unknown>): Promise<boolean> =>
    await move.then(
      () => {
        throw new Error("move unexpectedly succeeded");
      },
      (error: unknown) => isMoveUnsettled(error),
    );
  expect(await unsettled(removal.adopt("donor", "adopted"))).toBe(false);
  expect(await unsettled(removal.quarantine("donor"))).toBe(false);
  outcome = { kind: "unconfirmed" };
  expect(await unsettled(removal.adopt("donor", "adopted"))).toBe(true);
  expect(await unsettled(removal.quarantine("donor"))).toBe(true);
  outcome = {
    kind: "exited",
    code: 0,
    stdout: new Uint8Array(),
    stderr: new Uint8Array(),
    outputLimitReached: false,
  };
  expect(await removal.adopt("donor", "adopted")).toBe("/adopted");
});

// Kills: clearing a slot's stage through the plain runner, whose timeout can leave the helper running, or without its own deadline.
test("a slot's stage is cleared by a helper whose end is confirmed", async () => {
  const requests: Parameters<MoveRunner>[0][] = [];
  let outcome: MoveExit = { kind: "stopped" };
  const removal = new WorkspaceRemoval(
    "/",
    { argv: (_kind, action, args): string[] => ["/helper", action, ...args] },
    (argv) => ({ argv, env: {} }),
    () => Promise.reject(new Error("the clear must not use the plain runner")),
    60_000,
    (move) => {
      requests.push(move);
      return Promise.resolve(outcome);
    },
  );
  const cleared = async (): Promise<string> =>
    await removal.clearStage("/", "lease-a", 1234).then(
      () => "cleared",
      (error: unknown) => `${isMoveUnsettled(error) ? "unsettled" : "settled"}: ${String(error)}`,
    );
  expect(await cleared()).toBe(
    "settled: Error: Podman workspace stage removal did not finish; its helper was stopped",
  );
  outcome = { kind: "unconfirmed" };
  expect(await cleared()).toBe(
    "unsettled: Error: Podman workspace stage removal helper exit could not be confirmed",
  );
  outcome = {
    kind: "exited",
    code: 0,
    stdout: new Uint8Array(),
    stderr: new Uint8Array(),
    outputLimitReached: false,
  };
  expect(await cleared()).toBe("cleared");
  expect(requests).toHaveLength(3);
  for (const { argv, timeoutMs } of requests) {
    expect([argv[1], argv[2], argv.at(-1)]).toEqual(["remove-tree", "/", ".stage"]);
    expect(timeoutMs).toBe(1234);
  }
});

// Kills: a move helper that never receives its stdin input, or a stdout cap that drops the
// revalidate-adopt walk at the 4 KiB diagnostic cap or silently truncates it past the request's.
test("a move helper reads its stdin and reports stdout up to the request's cap", async () => {
  const input = new TextEncoder().encode("0123456789");
  const whole = await runMoveProcess({ ...request, argv: ["/bin/cat"], stdin: input });
  expect(whole).toMatchObject({ kind: "exited", code: 0, outputLimitReached: false });
  expect(whole.kind === "exited" && new TextDecoder().decode(whole.stdout)).toBe("0123456789");
  const capped = await runMoveProcess({
    ...request,
    argv: ["/bin/cat"],
    stdin: input,
    outputMaxBytes: 4,
  });
  expect(capped).toMatchObject({ kind: "exited", code: 0, outputLimitReached: true });
  expect(capped.kind === "exited" && new TextDecoder().decode(capped.stdout)).toBe("0123");
});

// Kills: starting a helper for a request that was already aborted, or treating it as possibly run.
test("a request aborted beforehand starts no helper", async () => {
  const { host, signals } = fakeHost({ exitOn: "start", code: 0 });
  const spawned: unknown[] = [];
  const recording: MoveHost = {
    ...host,
    spawn: (move) => {
      spawned.push(move);
      return host.spawn(move);
    },
  };
  const aborted = { ...request, signal: AbortSignal.abort() };
  expect(await runMoveProcess(aborted, recording, bounds)).toEqual({ kind: "stopped" });
  expect(spawned).toEqual([]);
  expect(signals).toEqual([]);
});

// Kills: letting an aborted helper run on to its deadline, or reporting an abort whose helper was
// not seen to end as settled.
test.each<[string, Script, MoveExit["kind"]]>([
  ["stopped and confirmed gone", { exitOn: "SIGKILL" }, "stopped"],
  ["unconfirmed when its group stays", { exitOn: "SIGTERM", groupGoneOn: "never" }, "unconfirmed"],
])("a helper aborted while it runs is %s", async (_name, script, kind) => {
  const { host, signals } = fakeHost(script);
  const abort = new AbortController();
  const waiting: MoveHost = {
    ...host,
    sleep: async (ms, signal): Promise<void> => {
      if (ms !== request.timeoutMs) {
        await host.sleep(ms, signal);
        return;
      }
      const woken = Promise.withResolvers<undefined>();
      signal?.addEventListener("abort", () => {
        woken.resolve(undefined);
      });
      abort.abort();
      await woken.promise;
    },
  };
  const outcome = await runMoveProcess({ ...request, signal: abort.signal }, waiting, bounds);
  expect(outcome.kind).toBe(kind);
  expect(signals).toEqual(["SIGTERM", "SIGKILL"]);
});

// Kills: taking a plain runner's word that an aborted helper ended, or doubting one that succeeded.
test("a plain runner confirms an aborted helper only when it succeeded", async () => {
  const ended = async (code: number, signal?: AbortSignal): Promise<MoveExit["kind"]> => {
    const run = commandMoveRunner(() =>
      Promise.resolve({
        code,
        stdout: new Uint8Array(),
        stderr: new Uint8Array(),
        timedOut: false,
        outputLimitReached: false,
        streamsClosedByBound: false,
        cpuS: 0,
        peakRssKiB: 0,
      }),
    );
    return (await run({ ...request, ...(signal === undefined ? {} : { signal }) })).kind;
  };
  expect(await ended(137, AbortSignal.abort())).toBe("unconfirmed");
  expect(await ended(0, AbortSignal.abort())).toBe("exited");
  expect(await ended(1)).toBe("exited");
});
