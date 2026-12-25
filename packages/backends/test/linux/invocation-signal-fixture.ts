import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import {
  type CommandResult,
  commandResult,
  fixture,
  group,
  leaf,
  root,
  rootPid,
} from "./invocation-cgroup-fixture.js";

export interface SignalProc {
  readonly pid: number;
  readonly ppid: number;
  readonly pgid: number;
  readonly sid: number;
  readonly startTime?: string;
  /** The cgroup the process is in; the leaf when omitted. */
  readonly cgroup?: string;
}

export interface SignalCase {
  readonly procs: readonly SignalProc[];
  /** The root start time the caller expects. */
  readonly expected?: string;
  readonly sig?: string;
  /** Whether the leaf directory exists at all. */
  readonly leafExists?: boolean;
  /** Whether a freeze request ever completes. */
  readonly freezes?: boolean;
}

export interface SignalRun {
  readonly code: number;
  readonly stdout: string;
  /** Every freeze write and kill, in order; each kill records the freeze state it ran under. */
  readonly log: readonly string[];
}

const leafGroup = `${group}/${leaf.leafName}`;

/** The wrapper root, one output relay, the payload group leader and one of its children. */
export const payloadTree: readonly SignalProc[] = [
  { pid: rootPid, ppid: 1, pgid: rootPid, sid: rootPid },
  { pid: 32, ppid: rootPid, pgid: rootPid, sid: rootPid },
  { pid: 40, ppid: rootPid, pgid: 40, sid: 40 },
  { pid: 41, ppid: 40, pgid: 40, sid: 40 },
];

function statLine(entry: SignalProc): string {
  const { pid, ppid, pgid, sid, startTime = root.startTime } = entry;
  return `${String(pid)} (a tricky ) name) S ${String(ppid)} ${String(pgid)} ${String(sid)} ${"0 ".repeat(15)}${startTime} 0\n`;
}

/**
 * Runs the signal script against a temporary /proc and cgroup tree. A printf override records each
 * freeze write and completes the freeze unless the case says otherwise; a kill override records
 * each delivery with the leaf's freeze state at that moment instead of signalling anything. The
 * script's pauses between polls return at once: a freeze that never completes is still polled the
 * full hundred times, without a hundred `sleep` launches that take longer than a test may on a
 * slow host.
 */
export async function runSignalShell(script: string, options: SignalCase): Promise<SignalRun> {
  const base = await mkdtemp(join(tmpdir(), "cell-signal-"));
  const leafDir = `${base}/sys/fs/cgroup${leafGroup}`;
  try {
    if (options.leafExists !== false) {
      await mkdir(leafDir, { recursive: true });
      await writeFile(`${leafDir}/cgroup.events`, "populated 1\nfrozen 0\n");
      await writeFile(`${leafDir}/cgroup.freeze`, "0\n");
      await writeFile(
        `${leafDir}/cgroup.procs`,
        options.procs.map(({ pid }) => `${String(pid)}\n`).join(""),
      );
    }
    for (const entry of options.procs) {
      const dir = `${base}/proc/${String(entry.pid)}`;
      await mkdir(dirname(`${dir}/stat`), { recursive: true });
      await writeFile(`${dir}/stat`, statLine(entry));
      await writeFile(`${dir}/cgroup`, `0::${entry.cgroup ?? leafGroup}\n`);
    }
    const shell = `
      base=$1; freezes=$2; shift 2
      printf() {
        if [ "$#" = 1 ] && { [ "$1" = 1 ] || [ "$1" = 0 ]; }; then
          command printf 'freeze:%s\\n' "$1" >> "$base/log"
          if [ "$1" = 1 ] && [ "$freezes" = yes ]; then
            command printf 'populated 1\\nfrozen 1\\n' > "$leaf/cgroup.events"
          fi
        fi
        command printf "$@"
      }
      kill() { command printf 'kill:%s %s\\n' "$(cat "$leaf/cgroup.freeze")" "$*" >> "$base/log"; }
      sleep() { :; }
      leaf=$1
      ${script.replaceAll("/proc/", `${base}/proc/`).replaceAll("/sys/fs/cgroup", `${base}/sys/fs/cgroup`)}
    `;
    const child = Bun.spawn({
      cmd: [
        "/bin/sh",
        "-c",
        shell,
        "test-signal",
        base,
        options.freezes === false ? "no" : "yes",
        leafDir,
        String(rootPid),
        options.expected ?? root.startTime,
        options.sig ?? "INT",
      ],
      stdout: "pipe",
      stderr: "ignore",
    });
    const [code, stdout] = await Promise.all([child.exited, new Response(child.stdout).text()]);
    const log = await readFile(`${base}/log`, "utf8").catch(() => "");
    return { code, stdout, log: log.split("\n").filter((row) => row !== "") };
  } finally {
    await rm(base, { recursive: true, force: true });
  }
}

/** The signal script exactly as the boundary sends it. */
export async function capturedSignalScript(): Promise<string> {
  const { boundary, onCommand } = fixture();
  let script = "";
  onCommand.run = (request): CommandResult => {
    script = request.argv.at(-6) ?? "";
    return { ...commandResult(), stdout: new TextEncoder().encode("none\n") };
  };
  await boundary.signalGroup({ leaf, root, sig: "SIGINT", deadline: 1_000 });
  return script;
}
