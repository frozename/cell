import type {
  LinuxBackendOptions,
  LinuxHelperEntry,
  SlotProjectAttrs,
  SlotProjectQuota,
  StorageIsolation,
  StorageProber,
  WorkspaceSlotConfig,
} from "@cell/backends";

import { expect } from "bun:test";
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import {
  type LinuxBackendInternals,
  LinuxContainerBackend,
  SCRATCH_CHECK_NAME,
} from "#linux-backend";

import {
  invocationGate,
  invocationInspection,
  invocationManagement,
  invocationProc,
} from "./invocation-fixture.js";

export const image = `cell-check@sha256:${"a".repeat(64)}`;
export const SLEEP_LONG_ENTERED = "sleep-long-entered";
export const SLEEP_LONG_RELEASE = "sleep-long-release";
export const limits = { memGiB: 4, cpuPct: 200, pids: 64, timeoutS: 1, outputMaxBytes: 16 };

interface Harness {
  readonly backend: LinuxContainerBackend;
  readonly root: string;
  /** Every fake podman call except the post-start scratch checks, one argument per line. */
  readonly argvLog: string;
  /** The post-start scratch check calls alone, which run in the background after each start. */
  readonly scratchLog: string;
  /** Every fake podman call, scratch checks included, in the order the fake recorded them. */
  readonly callLog: string;
  readonly envLog: string;
  readonly envFileLog: string;
  readonly stdinLog: string;
  readonly writerPidLog: string;
  readonly streamProgressLog: string;
}

interface ManagementSettings {
  readonly infoFailure?: boolean;
  readonly delayedInfo?: boolean;
  readonly probeInfoTimeoutMs?: number;
  readonly truncatedInfo?: boolean;
  readonly truncatedInspection?: boolean;
}

type BadInspection =
  | "dependency-rw"
  | "extra-mount"
  | "tmpfs-option"
  | "security-opt-substring"
  | "network"
  | "readonly"
  | "user"
  | "caps"
  | "capeff"
  | "memory"
  | "pids";

/** `gateFromProbe` leaves the invocation gate to the backend's own default and probe. */
interface HarnessSettings
  extends ManagementSettings, Readonly<Partial<Record<"gateFromProbe", boolean>>> {
  readonly helperEntry?: LinuxHelperEntry;
  readonly internals?: LinuxBackendInternals;
  readonly dependencyOptions?: Partial<
    Pick<
      LinuxBackendOptions,
      | "registry"
      | "dependencyFetcher"
      | "dependencyCacheRoot"
      | "serviceUid"
      | "dependencyFetchControlRoot"
      | "dependencyFetchTimeoutMs"
      | "lazyLeaseContainer"
    >
  >;
  readonly dependencyArchitecture?: string;
  readonly malformedDependencyFrame?: boolean;
  readonly workspaceSync?: boolean;
  readonly workspaceHelperScript?: string;
  readonly workspaceInspectScript?: string;
  readonly workspaceRevalidateScript?: string;
  readonly workspaceClearScript?: string;
  readonly workspaceSweepScript?: string;
  readonly workspaceStagingTimeoutMs?: number;
  readonly workspaceInspectionTimeoutMs?: number;
  readonly workspaceGcTimeoutMs?: number;
  readonly initName?: string;
  readonly output?: string;
  readonly streamBytes?: number;
  readonly stderr?: string;
  readonly exitCode?: number;
  readonly delaySeconds?: number;
  /**
   * Holds every `sleep-long` command at a gate instead of sleeping: the fake logs the
   * `SLEEP_LONG_ENTERED` argument to argvLog once the command runs and exits only after the
   * `SLEEP_LONG_RELEASE` file exists under the root.
   */
  readonly sleepLongGate?: boolean;
  readonly immediateExit?: boolean;
  readonly initMissing?: boolean;
  readonly backgroundWriter?: boolean;
  readonly cleanupToolMissing?: boolean;
  /** Makes every `podman unshare /bin/rm` fail, so a probe workspace removal cannot succeed. */
  readonly probeWorkspaceRemovalFailure?: boolean;
  readonly createConflict?: boolean;
  readonly startFailure?: boolean;
  readonly removeFailure?: boolean;
  readonly missingOnRepeatRemoval?: boolean;
  readonly reapFailure?: boolean;
  readonly missingPidsController?: boolean;
  readonly nonSystemdCgroupManager?: boolean;
  readonly slowReap?: boolean;
  readonly slowStopInvocation?: boolean;
  readonly blockedStopFailure?: boolean;
  readonly imageAllowlist?: readonly string[];
  readonly envAllowlist?: readonly string[];
  readonly badInspection?: BadInspection;
  readonly cgroupParent?: string;
  readonly cgroupParentApplied?: boolean;
  readonly sliceMissing?: boolean;
  readonly storageIsolation?: StorageIsolation;
  readonly workspaceSlots?: readonly (string | WorkspaceSlotConfig)[];
  /** Seconds the fake holds each scratch check before recording and answering it. */
  readonly scratchCheckDelaySeconds?: number;
  /**
   * The 1B-block size the fake df reports per tmpfs mount; defaults to the probe unit's split
   * rounded up to the 64 KiB page multiple the kernel reports back (589824).
   */
  readonly tmpfsReportedSize?: number;
  /**
   * The total inode count the fake df -i reports per tmpfs mount; defaults to the probe unit's
   * inode split (2048), the nr_inodes cap tmpfs reports back as its total.
   */
  readonly tmpfsReportedInodes?: number;
  /** The fake in-unit /proc/self/mountinfo per-mount options for /tmp; defaults to the hardened set. */
  readonly tmpfsMountOptions?: string;
  /** The fake in-unit `stat -c '%n %a %u %g'` line for /tmp; defaults to the sandbox-owned 1777 root. */
  readonly tmpfsRootStat?: string;
}

function fakeInfo(settings: HarnessSettings, storageRoot: string, runRoot: string): string {
  return JSON.stringify({
    host: {
      security: { rootless: true },
      cgroupManager: settings.nonSystemdCgroupManager === true ? "cgroupfs" : "systemd",
      cgroupVersion: "v2",
      cgroupControllers:
        settings.missingPidsController === true ? ["memory", "cpu"] : ["memory", "pids", "cpu"],
    },
    store: { graphRoot: storageRoot, runRoot },
  });
}

function fakeInspection(settings: HarnessSettings, root: string, canonicalRoot: string): string {
  return JSON.stringify([
    {
      Config: { User: settings.badInspection === "user" ? "0:0" : "1000:1000" },
      EffectiveCaps: settings.badInspection === "capeff" ? ["CAP_CHOWN"] : null,
      Mounts: [
        {
          Type: "bind",
          Source: join(canonicalRoot, "workspaces", "probe-fake-probe"),
          Destination: "/workspace",
          RW: true,
          Options: ["nosuid", "nodev", "rbind"],
        },
        {
          Type: "bind",
          Source: join(canonicalRoot, "dependencies"),
          Destination: "/workspace/node_modules",
          RW: settings.badInspection === "dependency-rw",
          // Real Podman 4.9.3 output: read-only shows as RW:false, and tmpfs mounts are absent here.
          Options: ["nosuid", "nodev", "rbind"],
        },
        // The sandbox tmpfs mounts are the unit's two named tmpfs volumes; real Podman 4.9.3 lists
        // them with the volume's _data path as Source and the processed --mount options.
        ...[
          ["/tmp", "tmp"],
          ["/home/sandbox", "home"],
        ].map(([destination, suffix]) => ({
          Type: "volume",
          Name: `cell.probe-fake-probe-${String(suffix)}`,
          Source: join(
            root,
            "podman",
            "root",
            "volumes",
            `cell.probe-fake-probe-${String(suffix)}`,
            "_data",
          ),
          Destination: destination,
          Driver: "local",
          RW: true,
          Options: [
            ...(settings.badInspection === "tmpfs-option" && destination === "/tmp"
              ? []
              : ["noexec"]),
            "nosuid",
            "nodev",
            "U",
            "rbind",
          ],
        })),
        ...(settings.badInspection === "extra-mount"
          ? [{ Type: "bind", Source: "/unexpected", Destination: "/unexpected", RW: true }]
          : []),
      ],
      HostConfig: {
        Binds: [
          `${join(root, "workspaces", "probe-fake-probe")}:/workspace:U,nosuid,nodev`,
          `${join(root, "dependencies")}:` +
            `/workspace/node_modules:${settings.badInspection === "dependency-rw" ? "rw" : "ro"},nosuid,nodev`,
          "cell.probe-fake-probe-tmp:/tmp:rw,noexec,nosuid,nodev,U,rprivate,rbind",
          "cell.probe-fake-probe-home:/home/sandbox:rw,noexec,nosuid,nodev,U,rprivate,rbind",
        ],
        Tmpfs: {},
        CapDrop: [
          ...(settings.badInspection === "caps" ? [] : ["CAP_AUDIT_WRITE"]),
          "CAP_CHOWN",
          "CAP_DAC_OVERRIDE",
          "CAP_FOWNER",
          "CAP_FSETID",
          "CAP_KILL",
          "CAP_MKNOD",
          "CAP_NET_BIND_SERVICE",
          "CAP_NET_RAW",
          "CAP_SETFCAP",
          "CAP_SETGID",
          "CAP_SETPCAP",
          "CAP_SETUID",
          "CAP_SYS_CHROOT",
        ],
        NetworkMode: settings.badInspection === "network" ? "bridge" : "none",
        UsernsMode: "private",
        Privileged: false,
        SecurityOpt: [
          settings.badInspection === "security-opt-substring"
            ? "prefix-no-new-privileges"
            : "no-new-privileges",
        ],
        ReadonlyRootfs: settings.badInspection !== "readonly",
        Memory: settings.badInspection === "memory" ? 1073741823 : 1073741824,
        PidsLimit: settings.badInspection === "pids" ? 31 : 32,
        NanoCpus: 1000000000,
      },
    },
  ]);
}

/**
 * The fake in-unit df, /proc/self/mountinfo, and stat output for the two sandbox tmpfs mounts.
 * The leading space anchors df and stat to the start of an argument: a workload exec's random
 * env file name can end in "df" just before its `--env` option.
 */
function tmpfsMountResponses(settings: HarnessSettings): string {
  return `*\\ df\\ -*) ${dfResponse(settings)} ;;
    */proc/self/mountinfo*) /usr/bin/printf '%s\\n' '1 0 0:1 / / ro,nosuid,nodev - overlay overlay rw' '2 1 0:2 / /tmp ${settings.tmpfsMountOptions ?? "rw,nosuid,nodev,noexec,relatime"} - tmpfs tmpfs rw,size=576k,nr_inodes=2048,mode=1777' '3 1 0:3 / /home/sandbox rw,nosuid,nodev,noexec,relatime - tmpfs tmpfs rw,size=576k,nr_inodes=2048,mode=700'; exit 0 ;;
    *\\ stat\\ -c*) /usr/bin/printf '%s\\n' '${settings.tmpfsRootStat ?? "/tmp 1777 1000 1000"}' '/home/sandbox 700 1000 1000'; exit 0 ;;`;
}

/**
 * A scratch check runs in the background after every start and can land at any time, so the fake
 * records it in its own log rather than argvLog and answers it before touching anything else,
 * env.log included. Every call, checks too, also lands in callLog in order.
 */
function scratchCheckCommand(
  settings: HarnessSettings,
  root: string,
  scratchLog: string,
  callLog: string,
): string {
  const delay = settings.scratchCheckDelaySeconds;
  return `case "$*" in *' ${SCRATCH_CHECK_NAME}')
  ${delay === undefined ? ":" : `/bin/sleep ${String(delay)}`}
  /usr/bin/printf '%s\\n' "$@" >> '${scratchLog}'
  /usr/bin/printf '%s\\n' "$@" >> '${callLog}'
  shift 4
  ${scratchCheckResponse(root)} ;;
esac`;
}

/**
 * The fake volume command records each created volume's o= options under the root, so the fake
 * scratch check can report the caps the kernel would apply. A `volume-create-fail` file fails the
 * create of the volume it names, and `volume ls` prints the `dangling-volumes` file.
 */
function volumeCommand(root: string): string {
  return [
    'if [ "$2" = create ]; then',
    `  if [ "$(/bin/cat '${root}/volume-create-fail' 2>/dev/null)" = "\${11}" ]; then exit 125; fi`,
    `  /bin/mkdir -p '${root}/volumes'; /usr/bin/printf '%s' "\${10#o=}" > '${root}/volumes/'"\${11}"`,
    "fi",
    `if [ "$2" = ls ]; then /bin/cat '${root}/dangling-volumes' 2>/dev/null; fi; exit 0`,
  ].join("\n");
}

/**
 * The fake in-unit scratch check: mountinfo, df -B1, df -i and stat sections built from the
 * unit's recorded volume options. A `scratch-unproven` file breaks one section: "type" reports
 * /tmp as the volume's host directory on ext4, "inodes" reports an inode total one off the cap,
 * "size" reports a size eight pages off, "flags" drops noexec, and "fail" exits nonzero.
 */
function scratchCheckResponse(root: string): string {
  const cap = (suffix: string, option: string, fallback: string): string =>
    `$(/usr/bin/sed -n 's/.*,${option}=\\([0-9]*\\).*/\\1/p' '${root}/volumes/'"$2-${suffix}" 2>/dev/null | /usr/bin/grep . || echo ${fallback})`;
  return [
    `scratch_fault=$(/bin/cat '${root}/scratch-unproven' 2>/dev/null)`,
    'if [ "$scratch_fault" = fail ]; then exit 1; fi',
    `tmp_bytes=${cap("tmp", "size", "1073741824")}; home_bytes=${cap("home", "size", "1073741824")}`,
    `tmp_inodes=${cap("tmp", "nr_inodes", "253952")}; home_inodes=${cap("home", "nr_inodes", "253952")}`,
    "tmp_type=tmpfs; tmp_flags=rw,nosuid,nodev,noexec,relatime",
    'case "$scratch_fault" in type) tmp_type=ext4 ;; flags) tmp_flags=rw,nosuid,nodev,relatime ;; inodes) tmp_inodes=$((tmp_inodes + 1)) ;; size) tmp_bytes=$((tmp_bytes + 524288)) ;; esac',
    "/usr/bin/printf '%s\\n' '1 0 0:1 / / ro,nosuid,nodev - overlay overlay rw' \"2 1 0:2 / /tmp $tmp_flags - $tmp_type tmpfs rw\" '3 1 0:3 / /home/sandbox rw,nosuid,nodev,noexec,relatime - tmpfs tmpfs rw'",
    "echo cell-scratch-section",
    '/usr/bin/printf \'Filesystem 1B-blocks Used Available Use%% Mounted on\\ntmpfs %s 0 %s 0%% /tmp\\ntmpfs %s 0 %s 0%% /home/sandbox\\n\' "$tmp_bytes" "$tmp_bytes" "$home_bytes" "$home_bytes"',
    "echo cell-scratch-section",
    '/usr/bin/printf \'Filesystem Inodes IUsed IFree IUse%% Mounted on\\ntmpfs %s 1 %s 1%% /tmp\\ntmpfs %s 1 %s 1%% /home/sandbox\\n\' "$tmp_inodes" "$tmp_inodes" "$home_inodes" "$home_inodes"',
    "echo cell-scratch-section",
    "/usr/bin/printf '%s\\n' '/tmp 1777 1000 1000' '/home/sandbox 700 1000 1000'",
    "exit 0",
  ].join("\n");
}

/** The fake in-unit df output: inode totals for df -i, byte sizes for df -B1. */
function dfResponse(settings: HarnessSettings): string {
  return `case "$*" in *\\ df\\ -i*) /usr/bin/printf 'Filesystem Inodes IUsed IFree IUse%% Mounted on\\ntmpfs ${String(settings.tmpfsReportedInodes ?? 2048)} 1 ${String(settings.tmpfsReportedInodes ?? 2048)} 1%% /tmp\\ntmpfs ${String(settings.tmpfsReportedInodes ?? 2048)} 1 ${String(settings.tmpfsReportedInodes ?? 2048)} 1%% /home/sandbox\\n'; exit 0 ;; esac; /usr/bin/printf 'Filesystem 1B-blocks Used Available Use%% Mounted on\\ntmpfs ${String(settings.tmpfsReportedSize ?? 589_824)} 0 ${String(settings.tmpfsReportedSize ?? 589_824)} 0%% /tmp\\ntmpfs ${String(settings.tmpfsReportedSize ?? 589_824)} 0 ${String(settings.tmpfsReportedSize ?? 589_824)} 0%% /home/sandbox\\n'; exit 0`;
}

function managementOutput(
  settings: ManagementSettings,
  command: "info" | "inspect",
  value: string,
): string {
  if (command === "info" && settings.infoFailure === true)
    return "/usr/bin/printf '%s' 'rootless info denied' >&2; exit 125";
  if (command === "info" && settings.delayedInfo === true)
    return `/bin/sleep 6; /usr/bin/printf '%s' '${value}'; exit 0`;
  if (
    (command === "info" && settings.truncatedInfo === true) ||
    (command === "inspect" && settings.truncatedInspection === true)
  )
    return "/usr/bin/head -c 1100000 /dev/zero; exit 0";
  return `/usr/bin/printf '%s' '${value}'; exit 0`;
}

function createResponse(settings: HarnessSettings): string {
  if (settings.createConflict === true)
    return `/usr/bin/printf '%s' 'container name is already in use' >&2; exit 125`;
  if (settings.sliceMissing === true)
    return `/usr/bin/printf '%s' 'cgroup parent "missing.slice" does not exist' >&2; exit 125`;
  return ":";
}

function cleanupResponse(settings: HarnessSettings, writerPidLog: string, root: string): string {
  if (settings.cleanupToolMissing === true) return "exit 127";
  if (settings.slowStopInvocation === true)
    return "/usr/bin/printf 'cleanup delayed' >&2; exec /bin/sleep 5";
  if (settings.blockedStopFailure === true) {
    const started = join(root, "stop-started");
    const resumed = join(root, "resume-stop");
    return `: > '${started}'; while [ ! -f '${resumed}' ]; do /bin/sleep 0.01; done; exit 127`;
  }
  if (settings.backgroundWriter === true)
    return `/bin/kill -KILL "$(/bin/cat '${writerPidLog}')" 2>/dev/null || :`;
  return ":";
}

function unshareResponse(settings: HarnessSettings, root: string): string {
  if (settings.workspaceSync !== true) return `exit ${String(settings.exitCode ?? 0)}`;
  const fixture = fileURLToPath(new URL("./workspace-helper-fixture.ts", import.meta.url));
  const dependencyFixture = fileURLToPath(
    new URL("./dependency-helper-fixture.ts", import.meta.url),
  );
  return `
    if [ "$2" = /bin/rm ]; then
      ${settings.probeWorkspaceRemovalFailure === true ? "exit 125;" : ""}
      case "$6" in */dependency-cache/staging/*)
        if [ -f '${root}/staging-rm-fail' ]; then exit 125; fi
        /bin/chmod -R u+w -- "$6" 2>/dev/null || : ;; esac
    fi
    if [ "$2" = /bin/rm ]; then /bin/rm -rf -- "$6"; exit $?; fi
    if [ "$4" = __cell-helper ]; then
      [ "$5" = 1 ] || exit 2
      helper_runtime="$3"
      helper_kind="$6"
      case "$helper_kind" in dependency|workspace) ;; *) exit 2 ;; esac
      shift 6
      set -- unshare -- "$helper_runtime" --no-env-file "/$helper_kind-helper.ts" "$@"
    fi
    case "$5" in
      */dependency-helper.ts)
        ${settings.malformedDependencyFrame === true ? 'if [ "$6" = inputs ]; then /usr/bin/printf x; exit 0; fi' : ":"}
        exec "$3" "$4" '${dependencyFixture}' "$6" "$7" \${8:+"$8"} \${9:+"$9"} \${10:+"\${10}"} ;;
      */workspace-helper.ts)
        case "$6" in
          measure-tree|remove-tree) if [ -f "$7/../tree-delay" ]; then exec /bin/sleep 2; fi ;;
        esac
        case "$6" in apply|publish) ${settings.workspaceHelperScript ?? ":"} ;; esac
        if [ "$6" = inspect ]; then ${settings.workspaceInspectScript ?? ":"}; fi
        if [ "$6" = revalidate ]; then ${settings.workspaceRevalidateScript ?? ":"}; fi
        if [ "$6" = clear ]; then ${settings.workspaceClearScript ?? ":"}; fi
        if [ "$6" = sweep ]; then ${settings.workspaceSweepScript ?? ":"}; fi
        exec "$3" "$4" '${fixture}' "$6" "$7" "$8" "$9" \${10:+"\${10}"} \${11:+"\${11}"} ;;
    esac
    shift 2; exec "$@"`;
}

function removalResponse(settings: HarnessSettings, removed: string): string {
  if (settings.removeFailure === true) return "exit 125";
  if (settings.missingOnRepeatRemoval === true)
    return `if [ -f '${removed}' ]; then /usr/bin/printf 'no such container' >&2; exit 1; fi; : > '${removed}'`;
  return `exit ${String(settings.exitCode ?? 0)}`;
}

function sleepLongHold(settings: HarnessSettings, root: string): string {
  if (settings.sleepLongGate === true)
    return `/usr/bin/printf '%s\\n' ${SLEEP_LONG_ENTERED} >> '${join(root, "argv.log")}'; while [ ! -f '${join(root, SLEEP_LONG_RELEASE)}' ]; do /bin/sleep 0.01; done`;
  return settings.delaySeconds === undefined
    ? ":"
    : `/usr/bin/printf '%s\\n' ${SLEEP_LONG_ENTERED} >> '${join(root, "argv.log")}'; /bin/sleep ${String(settings.delaySeconds)}`;
}

function dependencyBarrier(root: string, name: string): string {
  return `if [ -f '${root}/${name}-block' ]; then
    : > '${root}/${name}-entered'
    while [ ! -f '${root}/${name}-release' ]; do /bin/sleep 0.01; done
  fi`;
}

function createCommand(settings: HarnessSettings, root: string): string {
  return `case "$*" in *cell.fetch-*) ${dependencyBarrier(root, "fetch-create")} ;; *) ${dependencyBarrier(root, "lease-create")} ;; esac
    if [ -f '${root}/dependency-create-fail' ]; then exit 125; fi; ${createResponse(settings)}`;
}

function removeCommand(settings: HarnessSettings, root: string): string {
  return `case "$*" in *cell.fetch-*) if [ -f '${root}/fetch-rm-fail' ] && [ -f '${root}/fetch-started' ]; then
      /usr/bin/printf '%s\\n' 'runtime error: container monitor not found during removal' >&2; exit 125
    fi ;; esac
    case "$6" in cell-dependency-lease) ${dependencyBarrier(root, "lease-rm")} ;; esac
    ${removalResponse(settings, join(root, "removed"))}`;
}

function fetchExistsCommand(root: string): string {
  return `[ "$2" = exists ] || exit 125
    if [ -f '${root}/fetch-rm-fail' ] && [ -f '${root}/fetch-started' ]; then exit 0; fi
    exit 1`;
}

function timeoutOptions(
  settings: HarnessSettings,
): Pick<
  HarnessSettings,
  | "probeInfoTimeoutMs"
  | "workspaceStagingTimeoutMs"
  | "workspaceInspectionTimeoutMs"
  | "workspaceGcTimeoutMs"
> {
  return {
    ...(settings.probeInfoTimeoutMs === undefined
      ? {}
      : { probeInfoTimeoutMs: settings.probeInfoTimeoutMs }),
    ...(settings.workspaceStagingTimeoutMs === undefined
      ? {}
      : { workspaceStagingTimeoutMs: settings.workspaceStagingTimeoutMs }),
    ...(settings.workspaceInspectionTimeoutMs === undefined
      ? {}
      : { workspaceInspectionTimeoutMs: settings.workspaceInspectionTimeoutMs }),
    ...(settings.workspaceGcTimeoutMs === undefined
      ? {}
      : { workspaceGcTimeoutMs: settings.workspaceGcTimeoutMs }),
  };
}

function copyExecEnvFile(envFileLog: string): string {
  return `env_prev=""
    for env_arg in "$@"; do
      if [ "$env_prev" = --env-file ]; then /bin/cat "$env_arg" > '${envFileLog}'; fi
      env_prev=$env_arg
    done`;
}

/** Deterministic default: every harness root lives in one tmpdir, so report one shared device. */
const sameFilesystemProber: StorageProber = {
  device: () => Promise.resolve(1n),
  projectQuotaActive: () => Promise.resolve(false),
  slotProjectAttrs: () => Promise.resolve(undefined),
  slotQuota: () => Promise.resolve(undefined),
};

/**
 * A prober keyed by the harness root's well-known suffixes ("workspaces",
 * "dependency-cache", "podman/root") or by absolute path prefixes.
 */
export function fakeStorageProber(
  devices: Readonly<Record<string, bigint>>,
  quotaRoots: readonly string[] = [],
  slotQuota?: SlotProjectQuota,
): StorageProber {
  const covered = (path: string, base: string): boolean =>
    path === base ||
    path.startsWith(`${base}/`) ||
    path.endsWith(`/${base}`) ||
    path.includes(`/${base}/`);
  return {
    device: (path): Promise<bigint> => {
      for (const [base, device] of Object.entries(devices)) {
        if (covered(path, base)) return Promise.resolve(device);
      }
      return Promise.reject(new Error("no fake device for the probed path"));
    },
    projectQuotaActive: (path): Promise<boolean> =>
      Promise.resolve(quotaRoots.some((base) => covered(path, base))),
    // The fake simulates a correctly provisioned slot: its directory carries the project the
    // pool persists for it, with the inherit flag set.
    slotProjectAttrs: (_directory, project): Promise<SlotProjectAttrs> =>
      Promise.resolve({ projectId: project, projectInherit: true }),
    slotQuota: (): Promise<SlotProjectQuota | undefined> =>
      Promise.resolve(slotQuota === undefined ? undefined : { ...slotQuota }),
  };
}

function probePolicyOptions(
  settings: HarnessSettings,
): Pick<LinuxBackendOptions, "cgroupParentSlice" | "storageIsolation" | "workspaceSlots"> {
  return {
    ...(settings.cgroupParent === undefined ? {} : { cgroupParentSlice: settings.cgroupParent }),
    ...(settings.storageIsolation === undefined
      ? {}
      : { storageIsolation: settings.storageIsolation }),
    ...(settings.workspaceSlots === undefined ? {} : { workspaceSlots: settings.workspaceSlots }),
  };
}

function createHarnessBackend(
  settings: HarnessSettings,
  options: LinuxBackendOptions,
): LinuxContainerBackend {
  const configured =
    settings.helperEntry === undefined
      ? options
      : { ...options, helperEntry: settings.helperEntry };
  const internals: LinuxBackendInternals = {
    ...(settings.gateFromProbe === true ? {} : { invocationGateSupported: true }),
    invocationProc: invocationProc(options.root ?? ""),
    storageProber: sameFilesystemProber,
    ...settings.internals,
  };
  return new LinuxContainerBackend(configured, internals);
}

type HarnessLogs = Omit<Harness, "backend" | "root">;

function harnessLogs(root: string): HarnessLogs {
  return {
    argvLog: join(root, "argv.log"),
    scratchLog: join(root, "scratch.log"),
    callLog: join(root, "call.log"),
    envLog: join(root, "env.log"),
    envFileLog: join(root, "env-file.log"),
    stdinLog: join(root, "stdin.log"),
    writerPidLog: join(root, "writer.pid"),
    streamProgressLog: join(root, "stream.progress"),
  };
}

export async function harness(settings: HarnessSettings = {}): Promise<Harness> {
  const root = await mkdtemp(join(tmpdir(), "cell-podman-fake-"));
  const canonicalRoot = await realpath(root);
  const logs = harnessLogs(root);
  const { argvLog, scratchLog, callLog, envLog, envFileLog, stdinLog } = logs;
  const { writerPidLog, streamProgressLog } = logs;
  const fakePath = join(root, "bin", "podman");
  const storageRoot = join(root, "podman", "root");
  const runRoot = "/run/user/2000/cell-podman";
  const info = fakeInfo(settings, storageRoot, runRoot);
  const inspection = fakeInspection(settings, root, canonicalRoot);
  const output = settings.output ?? "ok";
  const stderr = settings.stderr ?? "";
  const exitCode = settings.exitCode ?? 0;
  const cgroupPath =
    settings.cgroupParent === undefined || settings.cgroupParentApplied === false
      ? "libpod-1.scope"
      : `${settings.cgroupParent}/libpod-1.scope`;
  // A test can hook every call: a `podman-hook` file under the root is sourced first, with the
  // call's arguments, and may answer the call itself or fall through to the fake below.
  const script = `#!/bin/sh
if [ -f '${root}/podman-hook' ]; then . '${root}/podman-hook'; fi
${scratchCheckCommand(settings, root, scratchLog, callLog)}
/usr/bin/printf '%s\\n' "$@" >> '${argvLog}'
/usr/bin/printf '%s\\n' "$@" >> '${callLog}'
shift 4
if [ "$1" = stop ] && [ "$2" = --time ]; then ${settings.slowReap === true ? "/bin/sleep 5; exit 0" : ":"}; fi
if [ "$1" = exec ]; then /usr/bin/env -0 > '${envLog}'; fi
case "$1" in
  info) ${managementOutput(settings, "info", info)} ;;
  inspect) ${invocationInspection()}; ${managementOutput(settings, "inspect", inspection)} ;;
  image) /usr/bin/printf '%s\\n' '${settings.dependencyArchitecture ?? "amd64"}' ;;
  create) ${createCommand(settings, root)} ;;
  start)
    if [ -f '${root}/recover-start-delay' ]; then /bin/sleep 2; fi
    case "$*" in
      *cell.fetch-*) /usr/bin/touch '${root}/fetch-started'
      if [ -f '${root}/fetch-start-block' ]; then
        while [ ! -f '${root}/fetch-start-release' ]; do /bin/sleep 0.05; done
      fi ;;
    esac
    if [ -f '${root}/dependency-start-fail' ]; then exit 125; fi; exit ${String(settings.startFailure === true ? 125 : exitCode)} ;;
  rm) ${removeCommand(settings, root)} ;; volume) ${volumeCommand(root)} ;;
  container) ${fetchExistsCommand(root)} ;;
  stop) exit ${String(settings.reapFailure === true ? 125 : exitCode)} ;;
  pause|unpause) if [ -f '${root}/'"$1"-fail ]; then exit 125; fi; exit 0 ;;
  unshare) ${invocationManagement(root, cleanupResponse(settings, writerPidLog, root))}; ${unshareResponse(settings, root)} ;;
  exec)
    ${copyExecEnvFile(envFileLog)}
    case "$*" in
      *uid_map*) /usr/bin/printf '0 2000 1\\n1 100000 10000\\n'; exit 0 ;;
      *gid_map*) /usr/bin/printf '0 2000 1\\n1 100000 10000\\n'; exit 0 ;;
      *"cat /proc/self/cgroup") /usr/bin/printf '0::/user.slice/user-1000.slice/${cgroupPath}\\n'; exit 0 ;;
      */proc/self/status*) /usr/bin/printf 'CapEff:\\t0000000000000000\\n'; exit 0 ;;
      */proc/1/comm*) ${settings.initMissing === true ? "exit 127" : `/usr/bin/printf '${settings.initName ?? "podman-init"}\\n'; exit 0`} ;;
      ${tmpfsMountResponses(settings)}
      *command\\ -v\\ cat*) /bin/cat; exit $? ;;
    esac
    ${invocationGate(root)}
    case "$*" in *cell-probe-boundary*) printf invocation-ready; exit 0 ;; esac
    if [ -f '${root}/exec-fail' ]; then exit 1; fi
    case "$*" in
      *stream-output*)
        stream_written=0
        while [ "$stream_written" -lt ${String(settings.streamBytes ?? 0)} ]; do
          stream_chunk=32768
          stream_remaining=$(( ${String(settings.streamBytes ?? 0)} - stream_written ))
          if [ "$stream_remaining" -lt "$stream_chunk" ]; then stream_chunk="$stream_remaining"; fi
          printf "%\${stream_chunk}s" "" | /usr/bin/tr ' ' x
          stream_written=$((stream_written + stream_chunk))
          /usr/bin/printf '%s' "$stream_written" > '${streamProgressLog}.tmp'
          /bin/mv '${streamProgressLog}.tmp' '${streamProgressLog}'
        done
        /usr/bin/head -c ${String(settings.streamBytes ?? 0)} /dev/zero | /usr/bin/tr '\\000' y >&2
        exit ${String(exitCode)} ;;
    esac
    case "$*" in
      *sleep-long*) ${sleepLongHold(settings, root)} ;;
    esac
    ${settings.backgroundWriter === true ? `/bin/sleep 30 & /usr/bin/printf '%s' "$!" > '${writerPidLog}'` : ":"}
    /usr/bin/printf '%s' '${output}'
    /usr/bin/printf '%s' '${stderr}' >&2
    ${settings.immediateExit === true ? ":" : `/bin/cat > '${stdinLog}'`}
    exit ${String(exitCode)} ;;
  *) exit ${String(exitCode)} ;;
esac
`;
  await installFakePodman(root, fakePath, streamProgressLog, script);
  let backend: LinuxContainerBackend;
  try {
    backend = createHarnessBackend(settings, {
      root,
      workspaceRoot: join(root, "workspaces"),
      dependencyRoot: join(root, "dependencies"),
      imageAllowlist: settings.imageAllowlist ?? [image],
      podmanPath: fakePath,
      home: join(root, "podman", "home"),
      configHome: join(root, "podman", "config"),
      containersConfig: join(root, "podman", "containers.conf"),
      serviceUid: 2000,
      serviceGid: 2000,
      identityProvider: (): { readonly uid: number; readonly gid: number } => ({
        uid: 2000,
        gid: 2000,
      }),
      idSource: (): string => "fake-probe",
      envAllowlist: settings.envAllowlist ?? ["CI"],
      ...timeoutOptions(settings),
      ...(settings.workspaceSlots === undefined ? {} : { workspaceSlots: settings.workspaceSlots }),
      ...settings.dependencyOptions,
      ...probePolicyOptions(settings),
    });
  } catch (error) {
    // A construction rejection must not leak the temporary state root the harness just created.
    await cleanup(root);
    throw error;
  }
  return { backend, root, ...logs };
}

async function installFakePodman(
  root: string,
  fakePath: string,
  streamProgressLog: string,
  script: string,
): Promise<void> {
  await mkdir(join(root, "bin"), { recursive: true });
  await mkdir(join(root, "podman"), { recursive: true });
  await writeFile(fakePath, script);
  await mkdir(join(root, "workspaces"), { recursive: true });
  await mkdir(join(root, "dependencies"));
  await mkdir(join(root, "invocation-proc"));
  await mkdir(join(root, "invocation-leaves"));
  await writeFile(streamProgressLog, "0");
  await chmod(fakePath, 0o755);
}

/** The number of scratch check calls in a fake podman log. */
export function scratchChecks(log: string): number {
  return log.split("\n").filter((argument) => argument === SCRATCH_CHECK_NAME).length;
}

/** How long a wait on a fake podman log polls before it fails. */
export const FAKE_LOG_WAIT_MS = 5_000;

/**
 * The timeout for a test that waits on a fake podman log. Bun's default equals the wait's bound,
 * so a missing record would end the test as a bare timeout, its cleanup cut short. This leaves
 * room for setup, the wait and a cleanup that can itself wait ten seconds for scratch checks.
 */
export const FAKE_LOG_TEST_TIMEOUT_MS = FAKE_LOG_WAIT_MS + 15_000;

/** Waits up to five seconds for a fake podman log to hold `count` scratch checks, then returns it. */
export async function scratchChecksLogged(path: string, count: number): Promise<string> {
  const deadline = Date.now() + FAKE_LOG_WAIT_MS;
  let log = await readOptional(path);
  while (scratchChecks(log) < count && Date.now() < deadline) {
    await Bun.sleep(20);
    log = await readOptional(path);
  }
  expect(scratchChecks(log)).toBe(count);
  return log;
}

/**
 * Waits up to five seconds for the fake podman to record `argument` as one argv line, proving the
 * call that carries it has been launched. Rejects with the bound's own message, never a hang.
 * Returns without error as soon as `cancel` aborts, so a caller that no longer needs the answer
 * leaves no poll running.
 */
export async function argumentLogged(
  path: string,
  argument: string,
  cancel?: AbortSignal,
): Promise<void> {
  await argumentsLogged(path, argument, 1, cancel);
}

/** Like `argumentLogged`, but waits for `count` argv lines equal to `argument`. */
export async function argumentsLogged(
  path: string,
  argument: string,
  count: number,
  cancel?: AbortSignal,
): Promise<void> {
  const deadline = Date.now() + FAKE_LOG_WAIT_MS;
  while (Date.now() < deadline) {
    if (cancel?.aborted === true) return;
    const seen = (await readOptional(path)).split("\n").filter((line) => line === argument);
    if (seen.length >= count) return;
    await Bun.sleep(10);
  }
  throw new Error("the fake Podman never recorded the expected argument");
}

async function readOptional(path: string): Promise<string> {
  return await readFile(path, "utf8").catch((error: unknown) => {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return "";
    throw error;
  });
}

/**
 * Waits up to ten seconds for the fake podman scratch checks still running under `root` to exit,
 * so a check a start left in the background never outlives the state root it writes into.
 */
async function settleScratchChecks(root: string): Promise<void> {
  const fake = join(root, "bin", "podman").replaceAll(/[.*+?^${}()|[\]\\]/gu, "\\$&");
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    let found: number;
    try {
      found = await Bun.spawn({
        cmd: ["pgrep", "-f", `${fake} .* ${SCRATCH_CHECK_NAME}$`],
        stdout: "ignore",
        stderr: "ignore",
      }).exited;
    } catch {
      return;
    }
    if (found !== 0) return;
    await Bun.sleep(20);
  }
}

export async function cleanup(root: string): Promise<void> {
  await settleScratchChecks(root);
  await rm(root, { recursive: true, force: true });
}

export async function rejectionReason(promise: Promise<unknown>): Promise<string> {
  return await promise.then(
    () => "resolved",
    (error: unknown) => String(error),
  );
}

export async function failure(promise: Promise<unknown>): Promise<unknown> {
  return await promise.then(
    () => undefined,
    (error: unknown) => error,
  );
}
