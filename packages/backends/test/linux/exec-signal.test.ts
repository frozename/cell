import type { IsolationUnit } from "@cell/executor";

import { expect, test } from "bun:test";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

import {
  argumentLogged,
  cleanup,
  harness,
  image,
  limits,
  rejectionReason,
  SLEEP_LONG_ENTERED,
  SLEEP_LONG_RELEASE,
} from "./harness.js";

type State = Awaited<ReturnType<typeof harness>>;

const execLimits = { ...limits, timeoutS: 10 };

/** Answers the signal and thaw scripts itself and records each call, one line per call. */
async function installSignalHook(root: string): Promise<string> {
  const log = join(root, "signals.log");
  await writeFile(
    join(root, "podman-hook"),
    `if [ "$5" = unshare ] && [ "\${10}" = cell-cgroup ]; then
  case "$9" in
    'printf 0 > "$1/cgroup.freeze"') /usr/bin/printf 'thaw %s\\n' "\${11}" >> '${log}'; exit 0 ;;
    *cgroup.freeze*)
      /usr/bin/printf 'signal %s %s %s\\n' "\${11}" "\${13}" "\${14}" >> '${log}'
      if [ -f '${root}/signal-fail' ]; then exit 1; fi
      /usr/bin/printf 'signalled\\n'; exit 0 ;;
  esac
fi
`,
  );
  return log;
}

async function logged(path: string): Promise<string[]> {
  const text = await readFile(path, "utf8").catch(() => "");
  return text.split("\n").filter((line) => line !== "");
}

function exec(state: State, leaseId: string, execId: string, argv: [string]): Promise<unknown> {
  return state.backend.execUnit({
    leaseId,
    execId,
    argv,
    cwd: ".",
    env: {},
    stdin: null,
    limits: execLimits,
    signal: new AbortController().signal,
  });
}

async function startedLease(state: State, leaseId: string): Promise<void> {
  await state.backend.createUnit({ leaseId, kind: "terminal", limits, image });
  await state.backend.startUnit(leaseId);
}

async function leaseUnit(
  state: State,
  leaseId: string,
  kind: "terminal" | "check",
): Promise<IsolationUnit> {
  const workspaceRoot = join(state.root, "workspaces", leaseId);
  await mkdir(workspaceRoot, { recursive: true });
  return await state.backend.createLease({ leaseId, kind, limits, workspaceRoot });
}

// Kills: exposing signal delivery without the opt-in, or for a kind with no invocation leaf.
test("a lease unit can signal only when signals are on and the kind has a leaf", async () => {
  const off = await harness();
  const on = await harness({ dependencyOptions: { execSignals: true } });
  try {
    expect("signal" in (await leaseUnit(off, "signal-off", "terminal"))).toBe(false);
    expect("signal" in (await leaseUnit(on, "signal-whole", "check"))).toBe(false);
    expect("signal" in (await leaseUnit(on, "signal-on", "terminal"))).toBe(true);
    await startedLease(off, "signal-direct-off");
    expect(
      await rejectionReason(off.backend.signalInvocation("signal-direct-off", "any", "SIGINT")),
    ).toContain("signals are unavailable");
  } finally {
    await cleanup(off.root);
    await cleanup(on.root);
  }
});

// Kills: signalling outside the live exec's leaf, losing its root identity or the signal name,
// launching it without its own process group, or signalling it again once it has finished.
test("signal reaches the live exec's leaf once and nothing after it ends", async () => {
  const state = await harness({ sleepLongGate: true, dependencyOptions: { execSignals: true } });
  try {
    await startedLease(state, "signal-live");
    const log = await installSignalHook(state.root);
    const running = exec(state, "signal-live", "live", ["sleep-long"]);
    await argumentLogged(state.argvLog, SLEEP_LONG_ENTERED);
    expect(await state.backend.signalInvocation("signal-live", "live", "SIGINT")).toBe(true);
    const [leafName] = (await readFile(state.argvLog, "utf8")).match(/^invoke-[\da-f-]+$/gm) ?? [];
    expect(await logged(log)).toEqual([
      `signal /sys/fs/cgroup/libpod-${"a".repeat(64)}.scope/${leafName ?? "missing"} 123 INT`,
    ]);
    expect(await readFile(state.argvLog, "utf8")).toContain("setsid env --default-signal=INT,QUIT");
    expect(await state.backend.signalInvocation("signal-live", "unknown", "SIGINT")).toBe(false);
    await writeFile(join(state.root, SLEEP_LONG_RELEASE), "");
    await running;
    expect(await state.backend.signalInvocation("signal-live", "live", "SIGKILL")).toBe(false);
    expect(await logged(log)).toHaveLength(1);
  } finally {
    await cleanup(state.root);
  }
});

// Kills: targeting by anything but the exec ID's own invocation, so a later exec is hit.
test("a signal for an earlier exec never reaches a later one", async () => {
  const state = await harness({ sleepLongGate: true, dependencyOptions: { execSignals: true } });
  try {
    await startedLease(state, "signal-later");
    const log = await installSignalHook(state.root);
    await exec(state, "signal-later", "earlier", ["tool"]);
    const running = exec(state, "signal-later", "later", ["sleep-long"]);
    await argumentLogged(state.argvLog, SLEEP_LONG_ENTERED);
    expect(await state.backend.signalInvocation("signal-later", "earlier", "SIGKILL")).toBe(false);
    expect(await logged(log)).toEqual([]);
    expect(await state.backend.signalInvocation("signal-later", "later", "SIGTERM")).toBe(true);
    const leaves = (await readFile(state.argvLog, "utf8")).match(/^invoke-[\da-f-]+$/gm) ?? [];
    const later = [...new Set(leaves)].at(-1) ?? "missing";
    expect(await logged(log)).toEqual([
      `signal /sys/fs/cgroup/libpod-${"a".repeat(64)}.scope/${later} 123 TERM`,
    ]);
    expect(leaves[0]).not.toBe(later);
    await writeFile(join(state.root, SLEEP_LONG_RELEASE), "");
    await running;
  } finally {
    await cleanup(state.root);
  }
});

// Kills: retrying a delivery whose outcome is unknown, or leaving the leaf frozen after it.
test("an unconfirmed delivery thaws the leaf once and is never retried", async () => {
  const state = await harness({ sleepLongGate: true, dependencyOptions: { execSignals: true } });
  try {
    await startedLease(state, "signal-fail");
    const log = await installSignalHook(state.root);
    await writeFile(join(state.root, "signal-fail"), "");
    const running = exec(state, "signal-fail", "live", ["sleep-long"]);
    await argumentLogged(state.argvLog, SLEEP_LONG_ENTERED);
    expect(
      await rejectionReason(state.backend.signalInvocation("signal-fail", "live", "SIGINT")),
    ).toContain("signal");
    const calls = await logged(log);
    expect(calls.map((line) => line.split(" ")[0])).toEqual(["signal", "thaw"]);
    await writeFile(join(state.root, SLEEP_LONG_RELEASE), "");
    await running;
  } finally {
    await cleanup(state.root);
  }
});
