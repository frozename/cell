import { type ExecClock, type ExecSignal, scheduleDeadline, systemClock } from "@cell/executor";
import { readdir } from "node:fs/promises";

import { ownsProcess, PROC_TEXT_MAX_BYTES, readProcText } from "./proc-text.js";
import {
  type CommandRequest,
  type CommandResult,
  podmanFailure,
  runPodmanProcess,
} from "./process.js";
import { childCgroups, findUnitWithHome, type ListCgroups } from "./unit-leftover.js";

export interface UnitCgroup {
  readonly path: string;
  readonly containerId: string;
}

export interface InvocationLeaf {
  readonly unitCgroup: UnitCgroup;
  readonly leafName: string;
}

export interface InvocationCgroupOptions {
  /** Build commands with the same storage roots and environment as the unit. */
  readonly base: (argv: readonly string[]) => CommandRequest;
  readonly run?: (request: CommandRequest) => Promise<CommandResult>;
  /** Reads at most the first `maxBytes` bytes of a kernel text file. */
  readonly readText?: (path: string, maxBytes: number) => Promise<string>;
  /** Whether a process runs as the service's own user. */
  readonly ownsProcess?: (pid: number) => Promise<boolean>;
  readonly listProc?: () => Promise<readonly string[]>;
  /** Names a cgroup's child cgroups; the host's cgroup tree by default. */
  readonly listDir?: ListCgroups;
  readonly clock?: ExecClock;
  /**
   * Stop a leaf on a kernel without `cgroup.kill` (before 5.14) by freezing it and sending each
   * member SIGKILL. Default false: such a stop fails, so the probe reports the boundary unavailable.
   */
  readonly freezeKill?: boolean;
  /**
   * Give each invocation's leaf a memory counter by delegating the unit's cgroup, so the host can
   * read the invocation's own memory peak. Default false: no unit cgroup is restructured, and a
   * stopped unit's clearing touches nothing but its leaves.
   */
  readonly memoryPeak?: boolean;
}

/** How the boundary looks at the host's processes and cgroups. */
export type InvocationProc = Pick<
  InvocationCgroupOptions,
  "listDir" | "listProc" | "ownsProcess" | "readText"
>;

export interface ExecRoot {
  readonly pid: number;
  readonly startTime: string;
}

const CGROUP_ROOT = "/sys/fs/cgroup";
const MANAGEMENT_MS = 3_000;
const POLL_MS = 25;
/** Holds any program name a process was started with: the kernel's longest path, with its NUL. */
const NAME_MAX_BYTES = 4_096;
/** The most text one scan of the host's processes reads, which only the service's own can add to. */
const SCAN_MAX_BYTES = 67_108_864;
const YAMA_SCOPE = "/proc/sys/kernel/yama/ptrace_scope";
/** The child of a delegated unit cgroup that holds the unit's own processes, beside its leaves. */
const UNIT_HOME = "cell-unit";
/**
 * A delegated unit takes further memory cgroups only while the per-CPU kernel accounting charged
 * to it is at most this share of its memory limit. An invocation cgroup removed while a page is
 * still charged to it, such as a file left in a tmpfs mount, stays as that accounting, and the
 * lease pays for it from its own limit.
 */
const ACCOUNTING_SHARE = 16;
const PLACE = [
  "set -f",
  "leaf=$1; pid=$2; expected=$3; client=$4; unit=$5; memory=$6",
  "leaf_group=${leaf#/sys/fs/cgroup}",
  `unit_path=/sys/fs/cgroup$unit; home_group=$unit/${UNIT_HOME}; home=/sys/fs/cgroup$home_group`,
  // Each refusal names its step from a fixed set, so a failure explains itself without values.
  'fail() { echo "cell-cgroup: $1" >&2; exit 1; }',
  'start_time() { stat=$(cat "/proc/$1/stat") || return 1; set -- ${stat##*) }; printf "%s" "${20}"; }',
  'read_group() { IFS= read -r current < "/proc/$1/cgroup"; }',
  'read_children() { children=$(cat "/proc/$pid/task/$pid/children" 2>/dev/null) || [ ! -d "/proc/$pid" ]; }',
  // An exited helper that is not yet reaped keeps its /proc entry but leaves its cgroup and can
  // never run again, so it counts as gone. So does one already inside do_exit (PF_EXITING, 0x4):
  // it cannot return to user space, and the kernel skips it when it migrates a process, so it stays
  // in the unit until it is a zombie. A gate sleep exits every 10 ms, and under load that window is
  // wide enough to be seen. A process in any other state must be in the leaf.
  'gone() { stat=$(cat "/proc/$1/stat" 2>/dev/null) || { [ ! -d "/proc/$1" ]; return; }; set -- ${stat##*) }; [ "$1" = Z ] || [ "$1" = X ] && return 0; case $7 in ""|*[!0-9]*) return 1 ;; esac; [ $(($7 & 4)) -ne 0 ]; }',
  // The unit's own processes are in the unit cgroup or, once it is delegated, in its home.
  'in_unit() { [ "$current" = "0::$unit" ] || [ "$current" = "0::$home_group" ]; }',
  'has_memory() { IFS= read -r controllers 2>/dev/null < "$unit_path/$1" || return 1; case " $controllers " in *" memory "*) return 0 ;; esac; return 1; }',
  // cgroup v2 gives a cgroup's children the memory controller only while the cgroup holds no
  // process of its own, so the unit's processes move to a home beside the leaves first. A process
  // that joins the unit meanwhile makes the kernel refuse the controller and is moved on the next
  // try. The runtime starts later execs in the home, where it then finds the unit's init. The
  // membership check and the move are adjacent builtins, as they are for a helper below: a PID
  // reused between them by another of this user's processes is moved too, and as its origin is
  // then unknown no recheck after the move could put it back. A kernel from 5.14 to 5.18 has the
  // controller but no memory.peak, so no leaf there could report a peak: the unit is left as it is.
  'delegate_unit() { has_memory cgroup.subtree_control && return 0; has_memory cgroup.controllers || return 1; [ -e "$unit_path/memory.peak" ] || return 1; mkdir -- "$home" 2>/dev/null || [ -d "$home" ] || return 1; tries=0; while :; do for member in $(cat "$unit_path/cgroup.procs" 2>/dev/null); do read_group "$member" 2>/dev/null && [ "$current" = "0::$unit" ] || continue; printf "%s\\n" "$member" > "$home/cgroup.procs" 2>/dev/null || :; done; printf "+memory" > "$unit_path/cgroup.subtree_control" 2>/dev/null && return 0; tries=$((tries+1)); [ "$tries" -lt 50 ] || return 1; sleep 0.01; done; }',
  // Whether the unit already holds more per-CPU accounting than its budget. A unit without a
  // memory limit has nothing to protect, and one whose accounting is unreadable is left as it is.
  `over_budget() { IFS= read -r limit 2>/dev/null < "$unit_path/memory.max" || return 1; case $limit in ""|*[!0-9]*) return 1 ;; esac; held=; while read -r key value; do [ "$key" != percpu ] || held=$value; done 2>/dev/null < "$unit_path/memory.stat"; case $held in ""|*[!0-9]*) return 1 ;; esac; [ "$held" -gt $((limit / ${String(ACCOUNTING_SHARE)})) ]; }`,
  // A unit that cannot be delegated still isolates and stops the invocation: only the leaf's
  // memory reading is lost. So it is in a unit over its budget, which is not delegated and, once
  // delegated, has the controller dropped: the leaves made from then on are no memory cgroups
  // and add nothing to what the unit holds. Dropping it moves no process, so it needs no turn.
  'case $memory in delegate|keep) if over_budget; then ! has_memory cgroup.subtree_control || printf "%s" "-memory" > "$unit_path/cgroup.subtree_control" 2>/dev/null || :; elif [ "$memory" = delegate ]; then delegate_unit || :; fi ;; esac',
  'mkdir -- "$leaf" || fail "leaf: create failed"',
  'read_group "$pid" && in_unit || fail "root: not in the unit cgroup"',
  "origin=${current#0::}",
  '[ -z "$client" ] || kill -0 "$client" 2>/dev/null || fail "client: exited"',
  '[ "$(start_time "$pid")" = "$expected" ] || fail "root: start time changed"',
  // The root can exit as soon as it has moved, so record its helpers first.
  'read_children || fail "root: children unreadable"; helpers=$children',
  'printf "%s\\n" "$pid" > "$leaf/cgroup.procs" || fail "root: move failed"',
  'observed=$(start_time "$pid" 2>/dev/null) || { [ ! -d "/proc/$pid" ] || fail "root: identity unreadable after the move"; }',
  'if [ -n "$observed" ] && [ "$observed" != "$expected" ]; then if read_group "$pid" 2>/dev/null && [ "$current" = "0::$leaf_group" ]; then printf "%s\\n" "$pid" > "/sys/fs/cgroup$origin/cgroup.procs"; fi; fail "root: replaced after the move"; fi',
  // Once the root has moved, any newly forked helper inherits the leaf.
  'read_children || fail "root: children unreadable"',
  'for child in $helpers $children; do gone "$child" && continue; if ! read_group "$child" 2>/dev/null; then gone "$child" || fail "helper: cgroup unreadable"; continue; fi; [ "$current" != "0::$leaf_group" ] || continue; in_unit || fail "helper: outside the unit cgroup"; printf "%s\\n" "$child" > "$leaf/cgroup.procs" || gone "$child" || fail "helper: move failed"; done',
  'read_children || fail "root: children unreadable"',
  'for child in $helpers $children; do gone "$child" && continue; if read_group "$child" 2>/dev/null; then [ "$current" = "0::$leaf_group" ] || gone "$child" || fail "helper: not in the leaf"; else gone "$child" || fail "helper: cgroup unreadable"; fi; done',
].join("; ");
// Without cgroup.kill the write would fail on cgroupfs; checking first keeps that refusal explicit.
const KILL = 'leaf=$1; [ -e "$leaf/cgroup.kill" ] || exit 1; printf "1\\n" > "$leaf/cgroup.kill"';
// Kernels before 5.14 have no cgroup.kill. A frozen leaf cannot fork, so one pass over its members
// then reaches every process in it, and a fatal signal still ends a frozen task. Every exit thaws
// the leaf; the caller proves the stop only by reading the leaf empty afterwards.
const FREEZE_KILL = [
  "leaf=$1",
  'if [ -e "$leaf/cgroup.kill" ]; then printf "1\\n" > "$leaf/cgroup.kill"; exit; fi',
  "trap 'printf 0 > \"$leaf/cgroup.freeze\"' EXIT",
  'frozen() { while IFS= read -r line; do [ "$line" != "frozen 1" ] || return 0; done < "$leaf/cgroup.events"; return 1; }',
  'printf 1 > "$leaf/cgroup.freeze" || exit 1',
  'i=0; until frozen; do i=$((i+1)); [ "$i" -lt 100 ] || exit 1; sleep 0.01; done',
  'for pid in $(cat "$leaf/cgroup.procs"); do kill -s KILL "$pid" 2>/dev/null || :; done',
].join("; ");
// A frozen task cannot exit, so while the leaf is frozen no member can free its PID or its group's
// ID for reuse: the group is chosen and signalled as one, and only from this invocation's leaf. The
// payload leader is the wrapper root's child that leads its own session, as the signallable wrapper
// starts it; the root itself must still be the one placed. Every exit thaws the leaf.
const SIGNAL = [
  "set -f",
  "leaf=$1; root=$2; expected=$3; sig=$4",
  "leaf_group=${leaf#/sys/fs/cgroup}",
  'case "$sig" in INT|TERM|KILL) ;; *) exit 1 ;; esac',
  'fields() { stat=$(cat "/proc/$1/stat" 2>/dev/null) || return 1; set -- ${stat##*) }; ppid=$2; pgid=$3; sid=$4; start=${20}; }',
  'in_leaf() { IFS= read -r current 2>/dev/null < "/proc/$1/cgroup" && [ "$current" = "0::$leaf_group" ]; }',
  'frozen() { while IFS= read -r line; do [ "$line" != "frozen 1" ] || return 0; done < "$leaf/cgroup.events"; return 1; }',
  '[ -d "$leaf" ] || { echo none; exit 0; }',
  "trap 'printf 0 > \"$leaf/cgroup.freeze\"' EXIT",
  'printf 1 > "$leaf/cgroup.freeze" || exit 1',
  'i=0; until frozen; do i=$((i+1)); [ "$i" -lt 100 ] || exit 1; sleep 0.01; done',
  'fields "$root" && [ "$start" = "$expected" ] && in_leaf "$root" || { echo none; exit 0; }',
  "leader=",
  'for pid in $(cat "$leaf/cgroup.procs"); do fields "$pid" || continue; [ "$ppid" = "$root" ] && [ "$pid" = "$pgid" ] && [ "$pid" = "$sid" ] && in_leaf "$pid" || continue; [ -z "$leader" ] || exit 1; leader=$pid; done',
  '[ -n "$leader" ] || { echo none; exit 0; }',
  'kill -s "$sig" -- "-$leader" || exit 1',
  "echo signalled",
].join("; ");
const THAW = 'printf 0 > "$1/cgroup.freeze"';
const SIGNAL_NAMES: Readonly<Record<string, string>> = {
  SIGINT: "INT",
  SIGTERM: "TERM",
  SIGKILL: "KILL",
};
const REMOVE = 'rmdir -- "$1"';
// Relative names keep thousands of leaves within one command's argument limit. Where units are
// delegated, a cgroup that still enables a controller for its children accepts no process, so one
// that outlived the stop would refuse the unit's next start: the controller is dropped before the
// leaves and the home go. `exec` makes the tracked process the one that removes them.
const REMOVE_ALL = [
  'cd -- "$1" || exit 1',
  "delegated=$2",
  '[ -z "$delegated" ] || printf "%s" "-memory" > cgroup.subtree_control || exit 1',
  'set -- invoke-*; [ "$1" != "invoke-*" ] || shift',
  `[ -z "$delegated" ] || [ ! -d ${UNIT_HOME} ] || set -- "$@" ${UNIT_HOME}`,
  '[ "$#" -gt 0 ] || exit 0',
  'exec rmdir -- "$@"',
].join("; ");

function containerIdValid(id: string): boolean {
  return /^[0-9a-f]{64}$/.test(id);
}

function absolutePathValid(path: string): boolean {
  return (
    path.startsWith("/") &&
    !/[\p{Cc}\uFFFD]/u.test(path) &&
    path
      .slice(1)
      .split("/")
      .every((part) => part !== "" && part !== "." && part !== "..")
  );
}

function validateUnitGroup(group: string, containerId: string): void {
  if (
    !containerIdValid(containerId) ||
    !absolutePathValid(group) ||
    !group.split(/[^\dA-Za-z]+/).includes(containerId)
  )
    throw new Error("invalid unit cgroup");
}

function parseCgroup(text: string): string {
  const row = text.endsWith("\n") ? text.slice(0, -1) : text;
  const group = row.slice(3);
  if (!row.startsWith("0::") || !absolutePathValid(group))
    throw new Error("invalid process cgroup");
  return group;
}

function leafPath({ unitCgroup, leafName }: InvocationLeaf): string {
  if (!unitCgroup.path.startsWith(`${CGROUP_ROOT}/`)) throw new Error("invalid unit cgroup path");
  validateUnitGroup(unitCgroup.path.slice(CGROUP_ROOT.length), unitCgroup.containerId);
  if (!/^[A-Za-z0-9][\dA-Za-z_-]{0,127}$/.test(leafName))
    throw new Error("invalid invocation leaf");
  return `${unitCgroup.path}/${leafName}`;
}

function pidValid(pid: number): boolean {
  return Number.isSafeInteger(pid) && pid > 0 && pid <= 2_147_483_647;
}

function pidFrom(text: string): number | undefined {
  const pid = Number(text);
  return pidValid(pid) && String(pid) === text ? pid : undefined;
}

function errorCode(error: unknown): unknown {
  return typeof error === "object" && error !== null && "code" in error ? error.code : undefined;
}

function optionValue(argv: readonly string[], option: string): string | undefined {
  const index = argv.indexOf(option, 1);
  return index < 0 || index !== argv.lastIndexOf(option) ? undefined : argv[index + 1];
}

/** The arguments a command line's start holds in full; each ends with NUL, so a cut one is left out. */
function wholeArguments(text: string): string[] {
  return text.split("\0").slice(0, -1);
}

function namesConmon(argv: readonly string[]): boolean {
  return argv[0]?.split("/").at(-1) === "conmon";
}

/** The runtime passes the session and its pid file ahead of the options that can grow long. */
function execConmonUnit(argv: readonly string[]): string | undefined {
  const session = optionValue(argv, "-u");
  const pidFile = optionValue(argv, "-p");
  if (
    session === undefined ||
    !/^[\dA-Za-z_-]+$/.test(session) ||
    pidFile === undefined ||
    !absolutePathValid(pidFile)
  )
    return undefined;
  const [name, leaf, userdata, containerId] = pidFile.split("/").reverse();
  if (
    name !== "exec_pid" ||
    leaf !== session ||
    userdata !== "userdata" ||
    containerId === undefined ||
    !containerIdValid(containerId) ||
    session === containerId
  )
    return undefined;
  return containerId;
}

function parseChildren(text: string): number[] {
  const row = text.trim();
  if (row === "") return [];
  return row.split(/\s+/).map((entry) => {
    const pid = pidFrom(entry);
    if (pid === undefined) throw new Error("invalid conmon child PID");
    return pid;
  });
}

function parseStat(pid: number, text: string): ExecRoot {
  // comm can contain spaces, newlines and parentheses; the numeric fields cannot.
  const end = text.lastIndexOf(") ");
  if (end === -1 || !text.startsWith(`${String(pid)} (`)) throw new Error("invalid process stat");
  const fields = text.slice(end + 2).split(" ");
  const startTime = fields[19];
  if (startTime === undefined || !/^\d+$/.test(startTime))
    throw new Error("invalid process identity");
  return { pid, startTime };
}

function counter(value: string | undefined, record: string): number {
  const count = value !== undefined && /^\d{1,20}$/.test(value) ? Number(value) : Number.NaN;
  if (!Number.isSafeInteger(count)) throw new Error(`invalid cgroup ${record} record`);
  return count;
}

function usageUsec(text: string): number {
  const rows = text.split("\n").filter((row) => row.startsWith("usage_usec "));
  return counter(rows.length === 1 ? rows[0]?.slice("usage_usec ".length) : undefined, "CPU");
}

function populated(text: string): boolean {
  const rows = text.split("\n").filter((row) => /^populated\b/.test(row));
  if (rows.length === 1 && rows[0] === "populated 0") return false;
  if (rows.length === 1 && rows[0] === "populated 1") return true;
  throw new Error("invalid cgroup population record");
}

export class InvocationCgroup {
  private readonly base: InvocationCgroupOptions["base"];
  private readonly run: NonNullable<InvocationCgroupOptions["run"]>;
  private readonly readHead: NonNullable<InvocationCgroupOptions["readText"]>;
  private readonly ownsProcess: NonNullable<InvocationCgroupOptions["ownsProcess"]>;
  private readonly listProc: NonNullable<InvocationCgroupOptions["listProc"]>;
  private readonly listDir: ListCgroups;
  private readonly clock: ExecClock;
  private readonly freezeKill: boolean;
  /** Whether units are delegated so that each leaf has a memory counter of its own. */
  readonly memoryPeak: boolean;
  /** The last freezer operation on each leaf; see `exclusive`. */
  private readonly freezing = new Map<string, Promise<void>>();
  private monitorScan: Promise<Map<string, number[]>> | undefined;

  constructor(options: InvocationCgroupOptions) {
    this.base = options.base;
    this.run = options.run ?? runPodmanProcess;
    this.readHead =
      options.readText ?? ((path, limit): Promise<string> => readProcText(path, limit));
    this.ownsProcess = options.ownsProcess ?? ((pid): Promise<boolean> => ownsProcess(pid));
    this.listProc = options.listProc ?? ((): Promise<string[]> => readdir("/proc"));
    this.listDir = options.listDir ?? childCgroups;
    this.clock = options.clock ?? systemClock;
    this.freezeKill = options.freezeKill === true;
    this.memoryPeak = options.memoryPeak === true;
  }

  async resolveUnitCgroup(pid: number, containerId: string): Promise<UnitCgroup> {
    if (!pidValid(pid)) throw new Error("invalid unit PID");
    const own = await this.processCgroup(pid);
    // The init of a delegated unit lives in the unit's home, one level below the unit cgroup.
    const group = own.endsWith(`/${UNIT_HOME}`) ? own.slice(0, -UNIT_HOME.length - 1) : own;
    validateUnitGroup(group, containerId);
    return { path: `${CGROUP_ROOT}${group}`, containerId };
  }

  /** The caller holds the workload at its start gate until placement succeeds. */
  async findExecRoot({
    containerId,
    marker,
  }: {
    containerId: string;
    marker: string;
  }): Promise<ExecRoot | undefined> {
    if (!containerIdValid(containerId) || marker === "" || marker.includes("\0"))
      throw new Error("invalid exec identity");
    let match: ExecRoot | undefined;
    for (const pid of (await this.execMonitors()).get(containerId) ?? []) {
      for (const child of await this.markedChildren(pid, marker, containerId)) {
        if (match !== undefined) throw new Error("ambiguous exec root");
        match = child;
      }
    }
    return match;
  }

  /**
   * On failure the caller keeps the gate closed and owns cleanup of the named leaf and unit.
   * `signal` only prevents a write that has not started; a started write runs to its deadline.
   * `memory` applies only where `memoryPeak` is on. With `delegate` the write first moves the
   * unit's own processes to the unit's home and enables the memory controller for its leaves. That
   * move takes every process it finds in the unit cgroup, so the caller must run no other
   * placement write on the unit meanwhile. With `keep` the write restructures nothing. Either
   * one leaves undelegated, or drops the controller from, a unit over its accounting budget.
   */
  async place({
    unitCgroup,
    leafName,
    root,
    clientPid,
    signal,
    memory,
    deadline = this.clock.now() + MANAGEMENT_MS,
  }: InvocationLeaf & {
    root: ExecRoot;
    clientPid?: number;
    signal?: AbortSignal;
    memory?: "delegate" | "keep";
    deadline?: number;
  }): Promise<InvocationLeaf> {
    const leaf = { unitCgroup, leafName };
    const path = leafPath(leaf);
    if (!pidValid(root.pid) || !/^\d+$/.test(root.startTime))
      throw new Error("invalid exec root identity");
    if (clientPid !== undefined && !pidValid(clientPid)) throw new Error("invalid exec client PID");
    try {
      // The workload passes its gate as soon as the root moves, while the write still checks its
      // helpers. Killing the write then leaves a placed root the stop cannot prove, which forces a
      // whole-unit restart that also ends the lease's other invocations.
      signal?.throwIfAborted();
      await this.unshare(
        deadline,
        PLACE,
        path,
        String(root.pid),
        root.startTime,
        clientPid === undefined ? "" : String(clientPid),
        unitCgroup.path.slice(CGROUP_ROOT.length),
        this.memoryPeak ? (memory ?? "") : "",
      );
      await this.byDeadline(deadline, () => this.verifyPlacement(root, path));
      return leaf;
    } catch (cause) {
      throw new Error("invocation cgroup placement failed", { cause });
    }
  }

  async requirePtraceScope(): Promise<void> {
    const scope = await this.readText(YAMA_SCOPE).catch(() => "");
    if (!/^0*[1-9]\d*$/.test(scope.trim()))
      throw new Error("host Yama ptrace_scope must be readable and at least 1");
  }

  async killAndProve({
    leaf,
    deadline,
  }: {
    leaf: InvocationLeaf;
    deadline: number;
  }): Promise<"proven" | "unproven"> {
    try {
      const path = leafPath(leaf);
      return await this.byDeadline(deadline, async (): Promise<"proven"> => {
        await this.requirePtraceScope();
        await (this.freezeKill
          ? this.exclusive(path, () => this.unshare(deadline, FREEZE_KILL, path))
          : this.unshare(deadline, KILL, path));
        while (this.remaining(deadline) > 0) {
          if (!populated(await this.readText(`${path}/cgroup.events`))) {
            await this.requirePtraceScope();
            return "proven";
          }
          const wait = Math.min(POLL_MS, this.remaining(deadline));
          await new Promise<void>((resolve) => this.clock.schedule(wait, resolve));
        }
        throw new Error("invocation cleanup deadline expired");
      });
    } catch {
      return "unproven";
    }
  }

  /**
   * Delivers `sig` once to the process group the invocation's payload leads, chosen and signalled
   * while the leaf is frozen. Resolves false when the leaf, its placed root or the payload group is
   * gone. Rejects when the delivery is not confirmed, after one attempt to thaw the leaf; the
   * signal command never runs twice, since a failure can follow a delivery.
   */
  async signalGroup({
    leaf,
    root,
    sig,
    deadline,
  }: {
    leaf: InvocationLeaf;
    root: ExecRoot;
    sig: ExecSignal;
    deadline: number;
  }): Promise<boolean> {
    const path = leafPath(leaf);
    const name = Object.hasOwn(SIGNAL_NAMES, sig) ? SIGNAL_NAMES[sig] : undefined;
    if (name === undefined) throw new Error("invalid invocation signal");
    if (!pidValid(root.pid) || !/^\d+$/.test(root.startTime))
      throw new Error("invalid exec root identity");
    const reply = await this.exclusive(path, async () => {
      const answer = await this.command(
        deadline,
        SIGNAL,
        path,
        String(root.pid),
        root.startTime,
        name,
      )
        .then((result) =>
          result.code === 0 && !result.timedOut ? new TextDecoder().decode(result.stdout) : "",
        )
        .catch(() => "");
      if (answer !== "signalled\n" && answer !== "none\n")
        await this.unshare(this.clock.now() + MANAGEMENT_MS, THAW, path).catch(() => undefined);
      return answer;
    });
    if (reply === "signalled\n") return true;
    if (reply === "none\n") return false;
    throw new Error("invocation signal delivery was not confirmed");
  }

  /**
   * With `freezeKill`, both a signal and a stop freeze the leaf and thaw it on exit, so either one's
   * thaw could release the other's frozen members early; this backend runs them on a leaf one at a
   * time. Without it a stop writes `cgroup.kill`, which ends frozen members too, and needs no turn.
   */
  private async exclusive<T>(path: string, work: () => Promise<T>): Promise<T> {
    if (!this.freezeKill) return await work();
    const previous = this.freezing.get(path) ?? Promise.resolve();
    const current = previous.then(work);
    const settled = current.then(
      () => undefined,
      () => undefined,
    );
    this.freezing.set(path, settled);
    try {
      return await current;
    } finally {
      if (this.freezing.get(path) === settled) this.freezing.delete(path);
    }
  }

  /**
   * The CPU time the kernel charged to the leaf, in microseconds. The host reads it directly, so
   * nothing running inside the unit can change what it reports; the leaf holds only the
   * invocation's own processes, so a concurrent invocation's CPU is never counted.
   */
  async cpuUsec(leaf: InvocationLeaf, deadline: number): Promise<number> {
    const path = leafPath(leaf);
    return await this.byDeadline(deadline, async () =>
      usageUsec(await this.readText(`${path}/cpu.stat`)),
    );
  }

  /**
   * The most memory the kernel had charged to the leaf at once, in bytes. Like the CPU counter it
   * is read on the host and covers only the invocation's own processes. The leaf is new for each
   * invocation, so the peak needs no reset. The read fails where the leaf has no `memory.peak`: on
   * a kernel before 5.19, or in a unit whose cgroup could not be delegated.
   */
  async memoryPeakBytes(leaf: InvocationLeaf, deadline: number): Promise<number> {
    const path = leafPath(leaf);
    return await this.byDeadline(deadline, async () => {
      const text = await this.readText(`${path}/memory.peak`);
      return counter(text.endsWith("\n") ? text.slice(0, -1) : text, "memory");
    });
  }

  /**
   * Whether the unit's leaves have a memory counter: `delegated` when its cgroup enables the
   * memory controller for its children. Otherwise `no-peak` when the unit cgroup itself has no
   * `memory.peak`, where no placement write would have tried, and `refused` when one tried and
   * the controller is still off.
   */
  async delegation(
    unit: UnitCgroup,
    deadline: number,
  ): Promise<"delegated" | "no-peak" | "refused"> {
    validateUnitGroup(unit.path.slice(CGROUP_ROOT.length), unit.containerId);
    return await this.byDeadline(deadline, async () => {
      const control = await this.readText(`${unit.path}/cgroup.subtree_control`).catch(() => "");
      if (control.trim().split(/\s+/).includes("memory")) return "delegated";
      const peak = await this.readText(`${unit.path}/memory.peak`).catch(() => undefined);
      return peak === undefined ? "no-peak" : "refused";
    });
  }

  async remove(leaf: InvocationLeaf, deadline = this.clock.now() + MANAGEMENT_MS): Promise<void> {
    const path = leafPath(leaf);
    try {
      await this.unshare(deadline, REMOVE, path);
    } catch (cause) {
      throw new Error("could not remove invocation leaf", { cause });
    }
  }

  async removeIfEmpty(leaf: InvocationLeaf, deadline: number): Promise<boolean> {
    const path = leafPath(leaf);
    const isPopulated = await this.byDeadline(deadline, async () =>
      populated(await this.readText(`${path}/cgroup.events`)),
    );
    if (isPopulated) return false;
    // rmdir is the final kernel check: an empty snapshot alone does not prove removal.
    await this.remove(leaf, deadline);
    return true;
  }

  /**
   * Clears every leaf of a stopped unit at once, however many invocations it ran. The last task can
   * still be exiting, and systemd can remove the scope at any point, so both are rechecked until
   * the deadline. Only an absent cgroup, or an empty one whose leaves are gone, counts as cleared.
   */
  async removeStoppedUnit(unit: UnitCgroup, deadline: number): Promise<void> {
    validateUnitGroup(unit.path.slice(CGROUP_ROOT.length), unit.containerId);
    let batch: Promise<boolean> | undefined;
    try {
      await this.byDeadline(deadline, async (): Promise<void> => {
        for (;;) {
          const events = await this.readUnitEvents(unit);
          if (events === undefined) return;
          if (!populated(events)) {
            batch = this.removeLeaves(unit, deadline);
            if (await batch) return;
          }
          const wait = Math.min(POLL_MS, this.remaining(deadline));
          await new Promise<void>((resolve) => this.clock.schedule(wait, resolve));
        }
      });
    } finally {
      // The deadline can win while a batch is running; the unit must not restart underneath it.
      await batch;
    }
  }

  /**
   * Clears the cgroup that a stopped unit of this container left delegated, found by the
   * container's ID because no placement names it any longer. Returns whether one was found empty
   * and cleared; a populated one belongs to a running unit and is left as it is.
   */
  async clearLeftoverUnit(containerId: string, deadline: number): Promise<boolean> {
    if (!containerIdValid(containerId)) throw new Error("invalid unit identity");
    const search = { root: CGROUP_ROOT, containerId, home: UNIT_HOME, list: this.listDir };
    const path = await this.byDeadline(deadline, () => findUnitWithHome(search));
    if (path === undefined) return false;
    const unit = { path, containerId };
    validateUnitGroup(path.slice(CGROUP_ROOT.length), containerId);
    const events = await this.byDeadline(deadline, () => this.readUnitEvents(unit));
    if (events === undefined || populated(events)) return false;
    return await this.removeLeaves(unit, deadline);
  }

  private removeLeaves(unit: UnitCgroup, deadline: number): Promise<boolean> {
    return this.unshare(deadline, REMOVE_ALL, unit.path, this.memoryPeak ? "1" : "").then(
      () => true,
      () => false,
    );
  }

  private async readUnitEvents(unit: UnitCgroup): Promise<string | undefined> {
    try {
      return await this.readText(`${unit.path}/cgroup.events`);
    } catch (error) {
      if (errorCode(error) === "ENOENT" || errorCode(error) === "ENODEV") return undefined;
      throw error;
    }
  }

  private execMonitors(): Promise<Map<string, number[]>> {
    return (this.monitorScan ??= this.scanMonitors().finally(() => {
      this.monitorScan = undefined;
    }));
  }

  /**
   * The exec monitors on the host, by the unit they belong to. A process that is not the service's
   * own costs one lookup and none of its text, so no unit's process adds to what a scan reads. A
   * scan that reaches its total fails: a partial one could overlook a second match.
   */
  private async scanMonitors(): Promise<Map<string, number[]>> {
    const monitors = new Map<string, number[]>();
    let total = 0;
    for (const entry of await this.listProc()) {
      const pid = pidFrom(entry);
      if (pid === undefined) continue;
      const { unit, bytes } = await this.monitoredUnit(pid);
      total += bytes;
      if (total > SCAN_MAX_BYTES) throw new Error("too much process text for one monitor scan");
      if (unit === undefined) continue;
      const pids = monitors.get(unit) ?? [];
      pids.push(pid);
      monitors.set(unit, pids);
    }
    return monitors;
  }

  /**
   * The unit whose exec a process monitors, and the bytes read to tell. The runtime runs a monitor
   * as the service's user, and a unit's user namespace gives its processes other users, so the
   * owner is checked before any text that a unit's process could have written. One scan serves
   * every search, so a process that cannot be examined is passed over; a search that finds no root
   * is repeated.
   */
  private async monitoredUnit(
    pid: number,
  ): Promise<{ readonly unit?: string | undefined; readonly bytes: number }> {
    const path = `/proc/${String(pid)}/cmdline`;
    let bytes = 0;
    try {
      if (!(await this.ownsProcess(pid))) return { bytes };
      let text = await this.readHead(path, NAME_MAX_BYTES);
      bytes = Buffer.byteLength(text);
      if (!namesConmon(wholeArguments(text))) return { bytes };
      if (bytes >= NAME_MAX_BYTES) {
        text = await this.readHead(path, PROC_TEXT_MAX_BYTES);
        bytes += Buffer.byteLength(text);
      }
      return { unit: execConmonUnit(wholeArguments(text)), bytes };
    } catch {
      return { bytes };
    }
  }

  /** Reads a whole record. One that fills the limit may be cut short, so it is refused. */
  private async readText(path: string): Promise<string> {
    const text = await this.readHead(path, PROC_TEXT_MAX_BYTES);
    if (Buffer.byteLength(text) >= PROC_TEXT_MAX_BYTES)
      throw new Error("kernel record is too long");
    return text;
  }

  /** A process that is gone has no text. */
  private async readProc(path: string, whole = true): Promise<string> {
    try {
      return await (whole ? this.readText(path) : this.readHead(path, PROC_TEXT_MAX_BYTES));
    } catch (error) {
      const code = errorCode(error);
      if (code === "ENOENT" || code === "ESRCH") return "";
      throw error;
    }
  }

  private async markedChildren(
    pid: number,
    marker: string,
    containerId: string,
  ): Promise<ExecRoot[]> {
    if ((await this.monitoredUnit(pid)).unit !== containerId) return [];
    // Only a conmon in the host PID namespace can identify a host-launched exec.
    const status = await this.readProc(`/proc/${String(pid)}/status`, false);
    // Only whole lines count: a record cut inside this one could hide the PID of a namespace.
    const lines = status.split("\n").slice(0, -1);
    const ns = lines.find((line) => line.startsWith("NSpid:"));
    if (ns?.slice(6).trim() !== String(pid)) return [];
    const path = `/proc/${String(pid)}/task/${String(pid)}/children`;
    const matches: ExecRoot[] = [];
    for (const child of parseChildren(await this.readProc(path))) {
      const root = await this.identity(child);
      if (root === undefined) continue;
      // The marker comes before the command, whose length the caller chooses.
      const argv = wholeArguments(await this.readProc(`/proc/${String(child)}/cmdline`, false));
      if (argv.includes(marker)) matches.push(root);
    }
    if (matches.length === 0) return [];
    const current = new Set(parseChildren(await this.readProc(path)));
    return matches.filter((child) => current.has(child.pid));
  }

  private async identity(pid: number): Promise<ExecRoot | undefined> {
    const identity = await this.readProc(`/proc/${String(pid)}/stat`);
    return identity === "" ? undefined : parseStat(pid, identity);
  }

  private async processCgroup(pid: number): Promise<string> {
    return parseCgroup(await this.readText(`/proc/${String(pid)}/cgroup`));
  }

  private async verifyPlacement(root: ExecRoot, leaf: string): Promise<void> {
    const proc = `/proc/${String(root.pid)}`;
    const group = await this.readProc(`${proc}/cgroup`);
    const identity = await this.readProc(`${proc}/stat`);
    if (identity === "") return;
    if (parseStat(root.pid, identity).startTime !== root.startTime)
      throw new Error("process identity changed during placement");
    if (`${CGROUP_ROOT}${parseCgroup(group)}` !== leaf)
      throw new Error("unexpected process cgroup after placement");
  }

  private remaining(deadline: number): number {
    const ms = deadline - this.clock.now();
    if (!Number.isFinite(ms) || ms <= 0) throw new Error("invocation cgroup deadline expired");
    return ms;
  }

  private async byDeadline<T>(deadline: number, work: () => Promise<T>): Promise<T> {
    const start = this.clock.now();
    const duration = this.remaining(deadline);
    let cancel: (() => void) | undefined;
    const expired = new Promise<never>((_resolve, reject) => {
      cancel = scheduleDeadline(this.clock, start, duration, () => {
        reject(new Error("invocation cgroup deadline expired"));
      });
    });
    try {
      const result = await Promise.race([expired, work()]);
      this.remaining(deadline);
      return result;
    } finally {
      cancel?.();
    }
  }

  private async unshare(deadline: number, script: string, ...args: string[]): Promise<void> {
    const result = await this.command(deadline, script, ...args);
    if (result.timedOut || result.code !== 0)
      throw podmanFailure("invocation cgroup command", result);
  }

  private async command(
    deadline: number,
    script: string,
    ...args: string[]
  ): Promise<CommandResult> {
    const argv = ["unshare", "--", "/bin/sh", "-c", script, "cell-cgroup", ...args];
    const timeoutMs = Math.ceil(this.remaining(deadline));
    let exit: Promise<number> | undefined;
    let result: CommandResult;
    try {
      result = await this.run({
        ...this.base(argv),
        timeoutMs,
        trackExit: (finished): void => {
          exit = finished;
        },
      });
    } finally {
      // An outstanding placement or removal must not cross a unit lifecycle transition.
      if (script !== KILL && script !== FREEZE_KILL) await exit;
    }
    return result;
  }
}
