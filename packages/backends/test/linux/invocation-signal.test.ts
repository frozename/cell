import { expect, test } from "bun:test";

import { InvocationBoundary } from "#linux-invocation-boundary";
import { InvocationCgroup } from "#linux-invocation-cgroup";

import {
  type CommandResult,
  commandResult,
  containerId,
  fixture,
  leaf,
  leafPath,
  root,
  rootPid,
} from "./invocation-cgroup-fixture.js";
import { capturedSignalScript, payloadTree, runSignalShell } from "./invocation-signal-fixture.js";

type Placement = Parameters<InvocationBoundary["signal"]>[0];
type SignalArgs = Parameters<InvocationCgroup["signalGroup"]>[0];

function replying(stdout: string, code = 0): CommandResult {
  return { ...commandResult(code), stdout: new TextEncoder().encode(stdout) };
}

const THAW = 'printf 0 > "$1/cgroup.freeze"';

// Kills: interpolating the leaf or root into shell text, or passing the contract name to kill.
test.each([
  ["SIGINT", "INT"],
  ["SIGTERM", "TERM"],
  ["SIGKILL", "KILL"],
] as const)("signalGroup passes %s as %s with the leaf and root identity", async (sig, name) => {
  const { boundary, onCommand, requests } = fixture();
  onCommand.run = (): CommandResult => replying("signalled\n");
  expect(await boundary.signalGroup({ leaf, root, sig, deadline: 1_000 })).toBe(true);
  expect(requests).toHaveLength(1);
  const argv = requests[0]?.argv ?? [];
  expect(argv.slice(-5)).toEqual(["cell-cgroup", leafPath, String(rootPid), "123", name]);
  expect(argv.at(-6)).not.toContain(leafPath);
  expect(argv.slice(5, 9)).toEqual(["unshare", "--", "/bin/sh", "-c"]);
});

// Kills: reporting a delivery for a gone group, or reading anything but the exact reply.
test("signalGroup reports a gone group as not signalled", async () => {
  const { boundary, onCommand, requests } = fixture();
  onCommand.run = (): CommandResult => replying("none\n");
  expect(await boundary.signalGroup({ leaf, root, sig: "SIGINT", deadline: 1_000 })).toBe(false);
  expect(requests).toHaveLength(1);
});

// Kills: retrying an unconfirmed delivery, leaving the leaf frozen, or trusting an odd reply.
test.each([
  ["a failed command", replying("", 1)],
  ["a timed-out command", { ...replying(""), timedOut: true }],
  ["an empty reply", replying("")],
  ["a repeated reply", replying("signalled\nsignalled\n")],
  ["an unknown reply", replying("maybe\n")],
] as const)("signalGroup thaws once and rejects after %s", async (_name, result) => {
  const { boundary, onCommand, requests } = fixture();
  onCommand.run = ({ argv }): CommandResult => (argv.includes(THAW) ? commandResult() : result);
  expect(
    await boundary.signalGroup({ leaf, root, sig: "SIGTERM", deadline: 1_000 }).catch(String),
  ).toMatch(/signal/);
  expect(requests.map(({ argv }) => argv.slice(-2))).toEqual([
    ["123", "TERM"],
    ["cell-cgroup", leafPath],
  ]);
  expect(requests[1]?.argv.at(-3)).toBe(THAW);
});

// Kills: running the signal command for an invalid leaf, root identity or signal name.
test.each([
  { leaf: { ...leaf, leafName: "../outside" }, root, sig: "SIGINT" },
  { leaf, root: { pid: 0, startTime: "123" }, sig: "SIGINT" },
  { leaf, root: { pid: rootPid, startTime: "1 2" }, sig: "SIGINT" },
  { leaf, root, sig: "SIGHUP" },
] as const)("signalGroup refuses %p before any command", async (args) => {
  const { boundary, requests } = fixture();
  const request = { ...args, deadline: 1_000 } as unknown as SignalArgs;
  expect(await boundary.signalGroup(request).catch(String)).toMatch(/invalid/);
  expect(requests).toEqual([]);
});

// Kills: signalling anything but the payload group, or signalling before the leaf is frozen.
test("the script signals only the payload group, once, while the leaf is frozen", async () => {
  const result = await runSignalShell(await capturedSignalScript(), { procs: payloadTree });
  expect(result).toEqual({
    code: 0,
    stdout: "signalled\n",
    log: ["freeze:1", "kill:1 -s INT -- -40", "freeze:0"],
  });
});

// Kills: signalling when the wrapper root is not the one placed, so a reused PID is trusted.
test.each([
  ["another start time", { procs: payloadTree, expected: "999" }],
  [
    "a root outside the leaf",
    {
      procs: payloadTree.map((entry) =>
        entry.pid === rootPid ? { ...entry, cgroup: "/" } : entry,
      ),
    },
  ],
  ["no payload leader", { procs: payloadTree.filter(({ pid }) => pid < 40) }],
] as const)("the script signals nothing for %s", async (_name, options) => {
  const result = await runSignalShell(await capturedSignalScript(), options);
  expect(result).toEqual({ code: 0, stdout: "none\n", log: ["freeze:1", "freeze:0"] });
});

// Kills: freezing or signalling a leaf that is already gone.
test("the script reports a removed leaf without touching it", async () => {
  const result = await runSignalShell(await capturedSignalScript(), {
    procs: payloadTree,
    leafExists: false,
  });
  expect(result).toEqual({ code: 0, stdout: "none\n", log: [] });
});

// Kills: choosing between two payload leaders, or signalling before the freeze completed.
test.each([
  [
    "two payload leaders",
    { procs: [...payloadTree, { pid: 42, ppid: rootPid, pgid: 42, sid: 42 }] },
  ],
  ["a freeze that never completes", { procs: payloadTree, freezes: false }],
] as const)(
  "the script fails without signalling for %s",
  async (_name, options) => {
    const result = await runSignalShell(await capturedSignalScript(), options);
    expect(result.code).not.toBe(0);
    expect(result.stdout).toBe("");
    expect(result.log).toEqual(["freeze:1", "freeze:0"]);
  },
  10_000,
);

// Kills: passing an arbitrary signal name through to kill.
test("the script refuses a signal outside the allowlist", async () => {
  const result = await runSignalShell(await capturedSignalScript(), {
    procs: payloadTree,
    sig: "HUP",
  });
  expect(result.code).not.toBe(0);
  expect(result.log).toEqual([]);
});

/** Records each signalGroup call and answers with the configured result. */
class SignalCgroups extends InvocationCgroup {
  readonly calls: SignalArgs[] = [];
  answer = true;

  constructor() {
    super({ base: (argv) => ({ argv, env: {} }) });
  }

  override signalGroup(args: SignalArgs): Promise<boolean> {
    this.calls.push(args);
    return Promise.resolve(this.answer);
  }
}

function boundary(): { boundary: InvocationBoundary; cgroups: SignalCgroups } {
  const cgroups = new SignalCgroups();
  return {
    cgroups,
    boundary: new InvocationBoundary(
      { base: (argv) => ({ argv, env: {} }), run: () => Promise.resolve(commandResult()) },
      cgroups,
    ),
  };
}

const unitCgroup = { path: "/sys/fs/cgroup/unit", containerId };
const placedLeaf = { unitCgroup, leafName: "inv-leaf" };

function placement(overrides: Partial<Placement> = {}): Placement {
  return {
    leafName: "inv-leaf",
    cancellation: new AbortController(),
    verified: true,
    leaf: placedLeaf,
    root,
    ...overrides,
  };
}

function bare(): Placement {
  return { leafName: "inv-leaf", cancellation: new AbortController(), verified: true };
}

// Kills: signalling an invocation whose placement was never proven or lost its leaf or root.
test.each([
  ["unverified", (): Placement => placement({ verified: false })],
  ["without a leaf", (): Placement => ({ ...bare(), root })],
  ["without a root", (): Placement => ({ ...bare(), leaf: placedLeaf })],
] as const)("the boundary does not signal a placement %s", async (_name, subject) => {
  const { boundary: target, cgroups } = boundary();
  expect(await target.signal(subject(), "SIGINT")).toBe(false);
  expect(cgroups.calls).toEqual([]);
});

// Kills: signalling an invocation whose stop has already begun.
test("the boundary does not signal a cancelled placement", async () => {
  const { boundary: target, cgroups } = boundary();
  const subject = placement();
  subject.cancellation.abort();
  expect(await target.signal(subject, "SIGTERM")).toBe(false);
  expect(cgroups.calls).toEqual([]);
});

// Kills: signalling a placement that has not settled, or handing the cgroup layer another target.
test("the boundary waits for an in-flight placement, then signals its leaf and root", async () => {
  const { boundary: target, cgroups } = boundary();
  const settle = Promise.withResolvers<undefined>();
  const subject = placement({ verified: false, finished: settle.promise });
  const signalled = target.signal(subject, "SIGKILL");
  await Bun.sleep(0);
  expect(cgroups.calls).toEqual([]);
  subject.verified = true;
  settle.resolve(undefined);
  expect(await signalled).toBe(true);
  expect(cgroups.calls).toMatchObject([{ leaf: placedLeaf, root, sig: "SIGKILL" }]);
  cgroups.answer = false;
  expect(await target.signal(subject, "SIGINT")).toBe(false);
});
