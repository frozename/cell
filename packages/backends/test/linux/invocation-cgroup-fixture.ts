import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { InvocationCgroup } from "#linux-invocation-cgroup";

type RunCommand = NonNullable<ConstructorParameters<typeof InvocationCgroup>[0]["run"]>;
export type CommandRequest = Parameters<RunCommand>[0];
export type CommandResult = Awaited<ReturnType<RunCommand>>;

export const containerId = "a".repeat(64);
export const group = `/user.slice/label$(false)/libpod-${containerId}.scope`;
export const unitCgroup = { path: `/sys/fs/cgroup${group}`, containerId };
export const leaf = { unitCgroup, leafName: "invoke-abc-123" };
export const leafPath = `${unitCgroup.path}/${leaf.leafName}`;
export const leafGroup = `${group}/${leaf.leafName}`;
/** Where a delegated unit keeps its own processes, beside its leaves. */
export const homeGroup = `${group}/cell-unit`;
export const marker = "per-exec-marker";
export const rootPid = 31;
export const root = { pid: rootPid, startTime: "123" };
export const placeArgs = { ...leaf, root };

export function commandResult(code = 0): CommandResult {
  return {
    code,
    stdout: new Uint8Array(),
    stderr: new Uint8Array(),
    timedOut: false,
    outputLimitReached: false,
    streamsClosedByBound: false,
    cpuS: 0,
    peakRssKiB: 0,
  };
}

export interface CgroupFixture {
  boundary: InvocationCgroup;
  files: Map<string, string>;
  requests: CommandRequest[];
  onCommand: { run?: (request: CommandRequest) => CommandResult | Promise<CommandResult> };
  /** Runs before each read is answered, so a test can change the host between two reads. */
  onRead: { read?: (path: string) => void };
  readErrors: Map<string, string>;
  reads: string[];
  /** The byte limit each read asked for and the bytes it was given, in the order of `reads`. */
  sizes: { readonly limit: number; readonly bytes: number }[];
  /** Processes that run as another user than the service. */
  foreign: Set<number>;
  /** Processes whose owner cannot be looked up. */
  unowned: Set<number>;
  advance: (ms: number) => void;
  /** Moves the clock without firing any timer, as a slow host would. */
  setNow: (ms: number) => void;
}

/** A host /proc and cgroup tree in memory, with a manual clock and a recorded command runner. */
export function fixture(
  options: { readonly freezeKill?: boolean; readonly memoryPeak?: boolean } = {},
): CgroupFixture {
  const files = new Map([["/proc/sys/kernel/yama/ptrace_scope", "1\n"]]);
  const requests: CommandRequest[] = [];
  const reads: string[] = [];
  const sizes: CgroupFixture["sizes"] = [];
  const foreign = new Set<number>();
  const unowned = new Set<number>();
  const onCommand: CgroupFixture["onCommand"] = {};
  const onRead: CgroupFixture["onRead"] = {};
  const readErrors = new Map<string, string>();
  const timers = new Map<() => void, number>();
  let now = 0;
  const boundary = new InvocationCgroup({
    ...options,
    base: (args): CommandRequest => ({
      argv: ["/podman", "--root", "/storage", "--runroot", "/run/storage", ...args],
      env: {},
    }),
    run: (request): Promise<CommandResult> => {
      requests.push(request);
      return Promise.resolve(onCommand.run?.(request) ?? commandResult());
    },
    // Like the host's reader, returns no more than the first `limit` bytes of the file.
    readText: (path, limit): Promise<string> => {
      reads.push(path);
      onRead.read?.(path);
      const value = files.get(path);
      const code = readErrors.get(path);
      const bytes = Buffer.from(value ?? "").subarray(0, limit);
      sizes.push({ limit, bytes: bytes.byteLength });
      return value === undefined || code !== undefined
        ? Promise.reject(Object.assign(new Error("cannot read file"), { code: code ?? "ENOENT" }))
        : Promise.resolve(bytes.toString("utf8"));
    },
    ownsProcess: (pid): Promise<boolean> =>
      unowned.has(pid)
        ? Promise.reject(Object.assign(new Error("cannot stat process"), { code: "EIO" }))
        : Promise.resolve(!foreign.has(pid)),
    listProc: (): Promise<string[]> =>
      Promise.resolve([...new Set([...files.keys()].map((path) => path.split("/")[2] ?? ""))]),
    // A directory is whatever some file lies below.
    listDir: (path): Promise<string[]> => {
      const below = [...files.keys()].filter((file) => file.startsWith(`${path}/`));
      const names = below.map((file) => file.slice(path.length + 1).split("/"));
      return Promise.resolve([
        ...new Set(names.flatMap((parts) => parts.slice(0, -1).slice(0, 1))),
      ]);
    },
    clock: {
      now: (): number => now,
      schedule: (ms, callback) => {
        timers.set(callback, now + ms);
        return (): void => {
          timers.delete(callback);
        };
      },
    },
  });
  const advance = (ms: number): void => {
    now += ms;
    for (const [callback, at] of [...timers]) {
      if (now < at || !timers.delete(callback)) continue;
      callback();
    }
  };
  const setNow = (ms: number): void => {
    now = ms;
  };
  return {
    boundary,
    files,
    requests,
    onCommand,
    onRead,
    readErrors,
    reads,
    sizes,
    foreign,
    unowned,
    advance,
    setNow,
  };
}

export function stat(pid: number, parent: number, startTime = "123"): string {
  return `${String(pid)} (a tricky ) name) S ${String(parent)} ${"0 ".repeat(17)}${startTime} 0\n`;
}

export function proc(
  files: Map<string, string>,
  pid: number,
  parent: number,
  cgroup = group,
): void {
  files.set(`/proc/${String(pid)}/stat`, stat(pid, parent));
  files.set(`/proc/${String(pid)}/cgroup`, `0::${cgroup}\n`);
}

export function conmonArgv(session: string, options: { pidFileSession?: string } = {}): string[] {
  const pidFile = `/run/storage/overlay-containers/${containerId}/userdata/${options.pidFileSession ?? session}/exec_pid`;
  return ["/usr/bin/conmon", "-u", session, "-p", pidFile];
}

export function conmon(
  files: Map<string, string>,
  pid: number,
  child: number,
  session: string,
  argv: readonly string[] = conmonArgv(session),
): void {
  files.set(`/proc/${String(pid)}/cmdline`, [...argv, ""].join("\0"));
  files.set(`/proc/${String(pid)}/status`, `NSpid:\t${String(pid)}\n`);
  files.set(`/proc/${String(pid)}/task/${String(pid)}/children`, `${String(child)} `);
  proc(files, child, pid);
  files.set(`/proc/${String(child)}/cmdline`, `/bin/sh\0${marker}\0`);
}

export interface PlacementCase {
  /** The client PID argument; empty means no client. */
  readonly client?: string;
  /** The start time the caller expects for the root. */
  readonly expected?: string;
  /** The root's children record. */
  readonly children?: string;
  /** Further live processes in the unit, children of the root. */
  readonly extraProcs?: readonly number[];
  /** The cgroup the root is in before the writer runs. */
  readonly rootGroup?: string;
  /** The cgroup the root's helper (PID 32) is in before the writer runs. */
  readonly helperGroup?: string;
  /** Whether the leaf exists before the writer runs. */
  readonly existingLeaf?: boolean;
}

/**
 * Runs the placement writer against a temporary /proc and cgroup tree. A printf override records
 * each PID written to a cgroup.procs file and, per mode, models what the kernel or a racing
 * process does at that point.
 */
export async function runPlacementShell(
  script: string,
  mode: string,
  options: PlacementCase = {},
): Promise<{ code: number; writes: string }> {
  const { code, writes } = await runPlacementShellWithStderr(script, mode, options);
  return { code, writes };
}

/** As runPlacementShell, and also returns the last PID written to the unit home's cgroup.procs. */
export async function runPlacementShellWithHome(
  script: string,
  mode: string,
  options: PlacementCase = {},
): Promise<{ code: number; writes: string; home: string }> {
  const { code, writes, home } = await runPlacementShellWithStderr(script, mode, options);
  return { code, writes, home };
}

/** As runPlacementShell, and also returns what the writer printed on stderr. */
export async function runPlacementShellWithStderr(
  script: string,
  mode: string,
  options: PlacementCase = {},
): Promise<{ code: number; writes: string; stderr: string; home: string }> {
  const base = await mkdtemp(join(tmpdir(), "cell-placement-"));
  const unit = `${base}/sys/fs/cgroup${group}`;
  const procDir = `${base}/proc`;
  const files = new Map<string, string>();
  proc(files, rootPid, 1, options.rootGroup);
  proc(files, 32, rootPid, options.helperGroup);
  for (const pid of options.extraProcs ?? []) proc(files, pid, rootPid);
  files.set(`/proc/31/task/31/children`, options.children ?? "32 33 ");
  try {
    await mkdir(`${base}/sys/fs/cgroup${homeGroup}`, { recursive: true });
    if (options.existingLeaf === true) await mkdir(`${unit}/${leaf.leafName}`);
    for (const [path, value] of files) {
      const file = `${base}${path}`;
      await mkdir(dirname(file), { recursive: true });
      await writeFile(file, value);
    }
    const shell = `
      base=$1; mode=$2; shift 2
      printf() {
        if [ "$#" = 2 ] && [ "$1" = "%s" ]; then command printf "$@"; return; fi
        builtin_printf=$2
        command printf '%s\\n' "$builtin_printf" >> "$base/writes"
        if [ "$builtin_printf" = 31 ] && { [ "$mode" = reuse ] || [ "$mode" = moved ]; }; then
          command printf '31 (replacement) S 1 ${"0 ".repeat(17)}456 0\\n' > "$base/proc/31/stat"
        fi
        if [ "$builtin_printf" != 32 ] || { [ "$mode" != stranded ] && [ "$mode" != move-refused ]; }; then
          command printf '0::%s\\n' "$group_for_write" > "$base/proc/$builtin_printf/cgroup"
        fi
        command printf "$@"
        case "$mode:$builtin_printf" in
          reuse:31) group_for_write=$unit ;;
          moved:31) command printf "0::/elsewhere\n" > "$base/proc/31/cgroup" ;;
          vanished:31) /bin/rm -r -- "$base/proc/31" ;;
          exiting:31)
            command printf '32 (sleep) Z 31 ${"0 ".repeat(17)}123 0\\n' > "$base/proc/32/stat"
            command printf '0::/\\n' > "$base/proc/32/cgroup" ;;
          live-elsewhere:31) command printf '0::/\\n' > "$base/proc/32/cgroup"; mode=stranded ;;
          unreadable:31) command printf '0::/\\n' > "$base/proc/32/cgroup"; chmod 000 "$base/proc/32/stat"; mode=stranded ;;
          cgroup-unreadable:31) /bin/rm -- "$base/proc/32/cgroup" ;;
          # The kernel refuses the helper's move: the write fails and the helper stays in the unit.
          move-refused:32) return 1 ;;
          # The helper is inside do_exit (PF_EXITING, 0x4) and still running: the kernel accepts
          # its write but skips the move, so it stays in the unit until it becomes a zombie.
          exiting-unmoved:31)
            command printf '32 (sleep) R 31 0 0 0 0 4 ${"0 ".repeat(12)}123 0\\n' > "$base/proc/32/stat"
            mode=stranded ;;
          # A live helper whose flags carry other bits, but not PF_EXITING.
          flagged-live:31)
            command printf '32 (sleep) S 31 0 0 0 0 4194368 ${"0 ".repeat(12)}123 0\\n' > "$base/proc/32/stat"
            mode=stranded ;;
        esac
      }
      # A leaf whose cgroup.procs cannot be opened for writing, as when the kernel refuses the move.
      if [ "$mode" = unwritable ]; then
        mkdir() { command mkdir "$@" && command mkdir -- "$leaf/cgroup.procs"; }
      fi
      group_for_write="$5/\${1##*/}"
      ${script.replaceAll("/proc/", `${procDir}/`).replaceAll("/sys/fs/cgroup", `${base}/sys/fs/cgroup`)}
    `;
    const child = Bun.spawn({
      cmd: [
        "/bin/sh",
        "-c",
        shell,
        "test-place",
        base,
        mode,
        `${unit}/${leaf.leafName}`,
        "31",
        options.expected ?? "123",
        options.client ?? "",
        group,
      ],
      stderr: "pipe",
    });
    const [code, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()]);
    const writes = await Bun.file(`${base}/writes`)
      .text()
      .catch(() => "");
    const home = await Bun.file(`${base}/sys/fs/cgroup${homeGroup}/cgroup.procs`)
      .text()
      .catch(() => "");
    return { code, writes, stderr, home };
  } finally {
    await rm(base, { recursive: true, force: true });
  }
}

/** The placement writer script exactly as the boundary sends it. */
export async function capturedPlacementScript(): Promise<string> {
  const { boundary, onCommand } = fixture();
  let script = "";
  onCommand.run = (request): CommandResult => {
    script = request.argv[request.argv.indexOf("-c") + 1] ?? "";
    return commandResult(1);
  };
  await boundary.place(placeArgs).catch(String);
  return script;
}
