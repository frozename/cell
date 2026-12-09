import { LinuxContainerBackend } from "@cell/backends";
import { expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const image = `cell-check@sha256:${"a".repeat(64)}`;
const limits = { memGiB: 4, cpuPct: 200, pids: 64, timeoutS: 1, outputMaxBytes: 16 };

interface Harness {
  readonly backend: LinuxContainerBackend;
  readonly root: string;
  readonly argvLog: string;
  readonly envLog: string;
  readonly stdinLog: string;
  readonly writerPidLog: string;
}

interface ManagementSettings {
  readonly infoFailure?: boolean;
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

interface HarnessSettings {
  readonly initName?: string;
  readonly output?: string;
  readonly stderr?: string;
  readonly exitCode?: number;
  readonly delaySeconds?: number;
  readonly immediateExit?: boolean;
  readonly initMissing?: boolean;
  readonly backgroundWriter?: boolean;
  readonly cleanupToolMissing?: boolean;
  readonly createConflict?: boolean;
  readonly infoFailure?: boolean;
  readonly truncatedInfo?: boolean;
  readonly truncatedInspection?: boolean;
  readonly missingPidsController?: boolean;
  readonly nonSystemdCgroupManager?: boolean;
  readonly runCleanupScript?: boolean;
  readonly badInspection?: BadInspection;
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
        ...(settings.badInspection === "extra-mount"
          ? [{ Type: "bind", Source: "/unexpected", Destination: "/unexpected", RW: true }]
          : []),
      ],
      HostConfig: {
        Binds: [
          `${join(root, "workspaces", "probe-fake-probe")}:/workspace:U,nosuid,nodev`,
          `${join(root, "dependencies")}:` +
            `/workspace/node_modules:${settings.badInspection === "dependency-rw" ? "rw" : "ro"},nosuid,nodev`,
        ],
        Tmpfs: {
          "/tmp": `mode=${settings.badInspection === "tmpfs-option" ? "1776" : "1777"},uid=1000,gid=1000,noexec,nosuid,nodev,rw,rprivate,tmpcopyup`,
          "/home/sandbox": "mode=0700,uid=1000,gid=1000,noexec,nosuid,nodev,rw,rprivate,tmpcopyup",
        },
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

function managementOutput(
  settings: ManagementSettings,
  command: "info" | "inspect",
  value: string,
): string {
  if (command === "info" && settings.infoFailure === true)
    return "/usr/bin/printf '%s' 'rootless info denied' >&2; exit 125";
  if (
    (command === "info" && settings.truncatedInfo === true) ||
    (command === "inspect" && settings.truncatedInspection === true)
  )
    return "/usr/bin/head -c 1100000 /dev/zero; exit 0";
  return `/usr/bin/printf '%s' '${value}'; exit 0`;
}

function cleanupResponse(
  settings: HarnessSettings,
  writerPidLog: string,
  procRoot: string,
): string {
  if (settings.cleanupToolMissing === true) return "exit 127";
  if (settings.runCleanupScript === true) return `/bin/sh -c "$6" "$7" "$8" '${procRoot}'`;
  if (settings.backgroundWriter === true)
    return `/bin/kill -KILL "$(/bin/cat '${writerPidLog}')" 2>/dev/null || :`;
  return ":";
}

async function harness(settings: HarnessSettings = {}): Promise<Harness> {
  const root = await mkdtemp(join(tmpdir(), "cell-podman-fake-"));
  const canonicalRoot = await realpath(root);
  const argvLog = join(root, "argv.log");
  const envLog = join(root, "env.log");
  const stdinLog = join(root, "stdin.log");
  const procRoot = join(root, "proc");
  const writerPidLog = join(root, "writer.pid");
  const fakePath = join(root, "bin", "podman");
  const storageRoot = join(root, "podman", "root");
  const runRoot = "/run/user/2000/cell-podman";
  const info = fakeInfo(settings, storageRoot, runRoot);
  const inspection = fakeInspection(settings, root, canonicalRoot);
  const output = settings.output ?? "ok";
  const stderr = settings.stderr ?? "";
  const exitCode = settings.exitCode ?? 0;
  const script = `#!/bin/sh
/usr/bin/printf '%s\\n' "$@" >> '${argvLog}'
shift 4
case "$*" in *cell-reap*) ${cleanupResponse(settings, writerPidLog, procRoot)}; exit $? ;; esac
/usr/bin/env -0 > '${envLog}'
case "$1" in
  info) ${managementOutput(settings, "info", info)} ;;
  inspect) ${managementOutput(settings, "inspect", inspection)} ;;
  create)
    ${settings.createConflict === true ? `/usr/bin/printf '%s' 'container name is already in use' >&2; exit 125` : ":"} ;;
  exec)
    case "$*" in
      *uid_map*) /usr/bin/printf '0 2000 1\\n1 100000 10000\\n'; exit 0 ;;
      *gid_map*) /usr/bin/printf '0 2000 1\\n1 100000 10000\\n'; exit 0 ;;
      */proc/self/status*) /usr/bin/printf 'CapEff:\\t0000000000000000\\n'; exit 0 ;;
      */proc/1/comm*) ${settings.initMissing === true ? "exit 127" : `/usr/bin/printf '${settings.initName ?? "podman-init"}\\n'; exit 0`} ;;
    esac
    case "$*" in
      *sleep-long*) ${settings.delaySeconds === undefined ? ":" : `/bin/sleep ${String(settings.delaySeconds)}`} ;;
    esac
    ${settings.backgroundWriter === true ? `/bin/sleep 30 & /usr/bin/printf '%s' "$!" > '${writerPidLog}'` : ":"}
    /usr/bin/printf '%s' '${output}'
    /usr/bin/printf '%s' '${stderr}' >&2
    ${settings.immediateExit === true ? ":" : `/bin/cat > '${stdinLog}'`}
    exit ${String(exitCode)} ;;
  *) exit ${String(exitCode)} ;;
esac
`;
  await Bun.write(join(root, "fake-script"), script);
  await mkdirPath(fakePath, join(root, "bin"), join(root, "podman"));
  await mkdir(join(root, "workspaces"));
  await mkdir(join(root, "dependencies"));
  if (settings.runCleanupScript === true) {
    await mkdir(join(procRoot, "self"), { recursive: true });
    await writeFile(join(procRoot, "self", "stat"), "1 (cleanup) S 0 9 9 0 0\n");
  }
  await chmod(fakePath, 0o755);
  const backend = new LinuxContainerBackend({
    root,
    workspaceRoot: join(root, "workspaces"),
    dependencyRoot: join(root, "dependencies"),
    imageAllowlist: [image],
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
    envAllowlist: ["CI"],
  });
  return { backend, root, argvLog, envLog, stdinLog, writerPidLog };
}

async function mkdirPath(fakePath: string, binPath: string, statePath: string): Promise<void> {
  await Bun.spawn({
    cmd: ["/bin/mkdir", "-p", binPath, statePath],
    stdout: "ignore",
    stderr: "ignore",
  }).exited;
  await writeFile(fakePath, await Bun.file(join(fakePath, "../../fake-script")).text());
}

async function cleanup(root: string): Promise<void> {
  await rm(root, { recursive: true, force: true });
}

async function rejectionReason(promise: Promise<unknown>): Promise<string> {
  return await promise.then(
    () => "resolved",
    (error: unknown) => String(error),
  );
}

// Kills: backend callers can choose an arbitrary workspace path or reuse a lease directory.
test("derives a fresh workspace from the lease id and refuses an existing directory", async () => {
  const state = await harness();
  const workspace = join(state.root, "workspaces", "unit-derived");
  try {
    await state.backend.createUnit({ leaseId: "unit-derived", kind: "check", limits, image });
    expect((await stat(workspace)).isDirectory()).toBe(true);
    expect(
      await rejectionReason(
        state.backend.createUnit({ leaseId: "unit-derived", kind: "check", limits, image }),
      ),
    ).toContain("workspace directory could not be created");
  } finally {
    await cleanup(state.root);
  }
});

// Kills: a Podman create name conflict triggers cleanup of a unit that existed before this call or hides Podman stderr.
test("does not remove a pre-existing unit after a create name conflict", async () => {
  const state = await harness({ createConflict: true });
  try {
    expect(
      await rejectionReason(
        state.backend.createUnit({ leaseId: "unit-conflict", kind: "check", limits, image }),
      ),
    ).toContain("isolation unit name conflict: container name is already in use");
    const argv = (await readFile(state.argvLog, "utf8")).trimEnd().split("\n");
    expect(argv).not.toContain("--force");
    expect(argv.filter((value) => value === "cell-unit-conflict")).toHaveLength(1);
  } finally {
    await cleanup(state.root);
  }
});

// Kills: the probe drops Podman's stderr when the info command fails.
test("includes bounded Podman stderr in an unavailable probe", async () => {
  const state = await harness({ infoFailure: true });
  try {
    expect(await state.backend.probe()).toEqual({
      available: false,
      detail: "Podman info failed with exit code 125: rootless info denied",
    });
  } finally {
    await cleanup(state.root);
  }
});

// Kills: the probe attempts to parse incomplete management JSON after the output bound is reached.
test("reports truncated Podman management JSON clearly", async () => {
  for (const [setting, detail] of [
    ["truncatedInfo", "Podman info output truncated"],
    ["truncatedInspection", "Podman inspect probe unit output truncated"],
  ] as const) {
    const state = await harness({ [setting]: true });
    try {
      expect(await state.backend.probe()).toEqual({ available: false, detail });
    } finally {
      await cleanup(state.root);
    }
  }
});

// Kills: a unit loses required isolation flags, image-volume suppression, or its explicit idle entrypoint.
test("creates a confined digest-pinned unit with the production isolation shape", async () => {
  const state = await harness();
  try {
    await state.backend.createUnit({
      leaseId: "unit-flags",
      kind: "check",
      limits,
      image,
    });
    const argv = (await readFile(state.argvLog, "utf8")).split("\n");
    expect(argv).toContain("--network=none");
    expect(argv).toContain("--pull=never");
    expect(argv).toContain("--image-volume=ignore");
    expect(argv).toContain("--read-only");
    expect(argv).toContain("--entrypoint");
    expect(argv).toContain("--init");
    expect(argv).toContain('["sleep","infinity"]');
    expect(argv).toContain(
      `${join(state.root, "workspaces", "unit-flags")}:/workspace:U,nosuid,nodev`,
    );
    expect(argv).toContain(
      `${join(state.root, "dependencies")}:/workspace/node_modules:ro,nosuid,nodev`,
    );
    expect(argv).toContain("--cap-drop=ALL");
    expect(argv).toContain("--security-opt=no-new-privileges");
    expect(argv).toContain("--userns=auto");
    expect(argv).toContain("--user=1000:1000");
    expect(argv).toContain("--pids-limit");
    expect(argv).toContain("64");
    expect(argv).toContain("--memory");
    expect(argv).toContain("4g");
    expect(argv).toContain("--cpus");
    expect(argv).toContain("2");
    expect(argv).toContain("--mount");
    expect(argv).toContain("type=tmpfs,dst=/tmp,tmpfs-mode=1777,U=true,noexec,nosuid,nodev");
    expect(argv).toContain(
      "type=tmpfs,dst=/home/sandbox,tmpfs-mode=0700,U=true,noexec,nosuid,nodev",
    );
  } finally {
    await cleanup(state.root);
  }
});

// Kills: argv is shell-interpreted or unapproved child environment entries leak into the Podman client.
test("production runner executes a fake Podman binary with literal argv, stdin, and minimal environment", async () => {
  const state = await harness();
  try {
    const shellPayload = `$(touch ${join(state.root, "marker")})`;
    await state.backend.execUnit({
      leaseId: "unit-argv",
      argv: ["tool", shellPayload, ";"],
      cwd: ".",
      env: { CI: "approved-value" },
      stdin: new Uint8Array([0, 255, 65]),
      limits,
      signal: new AbortController().signal,
    });
    const argv = (await readFile(state.argvLog, "utf8")).trimEnd().split("\n");
    const environment = (await readFile(state.envLog))
      .toString()
      .split("\0")
      .filter((entry) => entry !== "" && !/^(?:PWD|SHLVL|_)=/.test(entry));
    expect(await Bun.file(join(state.root, "marker")).exists()).toBe(false);
    expect(argv).toContain("tool");
    expect(argv).toContain(shellPayload);
    expect(argv).toContain(";");
    expect(argv).toContain(["CELL", "INVOCATION"].join("_"));
    expect(environment.sort()).toEqual(
      [
        `CI=approved-value`,
        `CONTAINERS_CONF=${join(state.root, "podman", "containers.conf")}`,
        `HOME=${join(state.root, "podman", "home")}`,
        `XDG_CONFIG_HOME=${join(state.root, "podman", "config")}`,
        "DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/2000/bus",
        `${["CELL", "INVOCATION"].join("_")}=cell-exec-fake-probe`,
        "PATH=/usr/bin:/bin",
        "XDG_RUNTIME_DIR=/run/user/2000",
      ].sort(),
    );
    expect((await readFile(state.stdinLog)).toString("hex")).toBe("00ff41");
  } finally {
    await cleanup(state.root);
  }
});

// Kills: the runner retries writes after EPIPE instead of returning from the write loop.
test("returns the primary result when the child closes a large stdin stream", async () => {
  const state = await harness({ immediateExit: true });
  try {
    const result = await state.backend.execUnit({
      leaseId: "unit-closed-stdin",
      argv: ["exit-now"],
      cwd: ".",
      env: {},
      stdin: new Uint8Array(1_048_576),
      limits,
      signal: new AbortController().signal,
    });
    expect(result.code).toBe(0);
    expect(result.timedOut).toBe(false);
  } finally {
    await cleanup(state.root);
  }
});

// Kills: the backend accepts an identity whose derived Podman runroot exceeds 50 characters.
test("rejects an overlong identity-derived Podman runroot", async () => {
  const root = await mkdtemp(join(tmpdir(), "cell-podman-long-runroot-"));
  const longUid = 1e33;
  try {
    expect(
      () =>
        new LinuxContainerBackend({
          root,
          workspaceRoot: join(root, "workspaces"),
          dependencyRoot: join(root, "dependencies"),
          imageAllowlist: [image],
          podmanPath: "/usr/bin/podman",
          home: join(root, "podman", "home"),
          configHome: join(root, "podman", "config"),
          containersConfig: join(root, "podman", "containers.conf"),
          serviceUid: longUid,
          serviceGid: 2000,
          identityProvider: (): { readonly uid: number; readonly gid: number } => ({
            uid: longUid,
            gid: 2000,
          }),
          envAllowlist: [],
        }),
    ).toThrow("runroot exceeds the 50 character limit");
  } finally {
    await cleanup(root);
  }
});

// Kills: a descendant holding stdout changes a successful primary exit into a timeout or blocks stream draining.
test("kills stream-holding descendants after a terminal command exits", async () => {
  const state = await harness({ backgroundWriter: true });
  try {
    const result = await state.backend.execUnit({
      leaseId: "unit-writer",
      argv: ["returns-first"],
      cwd: ".",
      env: {},
      stdin: null,
      limits,
      signal: new AbortController().signal,
    });
    expect(result.code).toBe(0);
    expect(result.timedOut).toBe(false);
    expect(new TextDecoder().decode(result.stdout)).toBe("ok");
  } finally {
    await cleanup(state.root);
  }
});

// Kills: check completion returns before container descendants are reaped or destroys the multi-exec lease.
test("restarts a check unit after exec while preserving its lease", async () => {
  const state = await harness();
  try {
    await state.backend.createUnit({
      leaseId: "unit-reap",
      kind: "check",
      limits,
      image,
    });
    await state.backend.startUnit("unit-reap");
    const result = await state.backend.execUnit({
      leaseId: "unit-reap",
      argv: ["check"],
      cwd: ".",
      env: {},
      stdin: null,
      limits,
      signal: new AbortController().signal,
    });
    const argv = (await readFile(state.argvLog, "utf8")).trimEnd().split("\n");
    expect(result.code).toBe(0);
    expect(argv.slice(-4)).toEqual(["restart", "--time", "0", "cell-unit-reap"]);
    expect(await state.backend.killUnit("unit-reap")).toBe(true);
  } finally {
    await cleanup(state.root);
  }
});

// Kills: the production runner discards Podman exit status or stderr bytes.
test("preserves scripted fake Podman output and exit status", async () => {
  const state = await harness({ output: "partial", stderr: "error", exitCode: 7 });
  try {
    const result = await state.backend.execUnit({
      leaseId: "unit-status",
      argv: ["tool"],
      cwd: ".",
      env: {},
      stdin: null,
      limits,
      signal: new AbortController().signal,
    });
    expect(result.code).toBe(7);
    expect(new TextDecoder().decode(result.stdout)).toBe("partial");
    expect(new TextDecoder().decode(result.stderr)).toBe("error");
  } finally {
    await cleanup(state.root);
  }
});

// Kills: an abort kills earlier terminal work or omits ancestry checks for detached invocation descendants.
test("stops only the aborted invocation for terminal units", async () => {
  const state = await harness({ delaySeconds: 3, runCleanupScript: true });
  try {
    await state.backend.createUnit({
      leaseId: "unit-abort",
      kind: "terminal",
      limits,
      image,
    });
    await state.backend.startUnit("unit-abort");
    const abort = new AbortController();
    const execution = state.backend.execUnit({
      leaseId: "unit-abort",
      argv: ["sleep-long"],
      cwd: ".",
      env: {},
      stdin: null,
      limits,
      signal: abort.signal,
    });
    setTimeout(() => {
      abort.abort();
    }, 100);
    await execution;
    const argv = (await readFile(state.argvLog, "utf8")).trimEnd().split("\n");
    expect(argv).toContain("cell-reap");
    expect(argv.some((argument) => argument.includes('members=""'))).toBe(true);
    expect(argv.some((argument) => argument.includes("parent=$2"))).toBe(true);
    expect(argv.some((argument) => argument.endsWith("exit 0"))).toBe(true);
    expect(argv).not.toContain("restart");
  } finally {
    await cleanup(state.root);
  }
});

// Kills: cleanup exit 127 is treated as an ordinary Podman failure instead of retiring the slot.
test("retires a terminal slot when Podman cleanup tooling is missing", async () => {
  const state = await harness({ cleanupToolMissing: true, delaySeconds: 1 });
  try {
    await state.backend.createUnit({ leaseId: "unit-retire", kind: "terminal", limits, image });
    await state.backend.startUnit("unit-retire");
    const abort = new AbortController();
    const execution = state.backend.execUnit({
      leaseId: "unit-retire",
      argv: ["sleep-long"],
      cwd: ".",
      env: {},
      stdin: null,
      limits,
      signal: abort.signal,
    });
    setTimeout((): void => {
      abort.abort();
    }, 100);
    expect(await rejectionReason(execution)).toContain("slot must be retired");
  } finally {
    await cleanup(state.root);
  }
});

// Kills: output is not capped, timeout is ignored, or cwd is resolved on the host.
test("caps output, enforces timeout, and sends cwd relative to the sandbox", async () => {
  const state = await harness({ output: "abcdefghijklmnopqrstuvwxyz", delaySeconds: 3 });
  try {
    const capped = await state.backend.execUnit({
      leaseId: "unit-output",
      argv: ["tool"],
      cwd: "nested/project",
      env: {},
      stdin: null,
      limits,
      signal: new AbortController().signal,
    });
    const timed = await state.backend.execUnit({
      leaseId: "unit-timeout",
      argv: ["sleep-long"],
      cwd: ".",
      env: {},
      stdin: null,
      limits,
      signal: new AbortController().signal,
    });
    const argv = (await readFile(state.argvLog, "utf8")).trimEnd().split("\n");
    expect(capped.stdout.byteLength).toBe(16);
    expect(capped.outputLimitReached).toBe(true);
    expect(timed.timedOut).toBe(true);
    expect(argv).toContain("/workspace/nested/project");
  } finally {
    await cleanup(state.root);
  }
});

// Kills: Podman 4.9 mount option ordering or extra options reject a valid unit, or probe skips production isolation checks.
test("probe accepts Podman 4.9 mount tuples and validates the auto-userns unit", async () => {
  const state = await harness();
  try {
    expect(await state.backend.probe()).toEqual({
      available: true,
      detail: "rootless Podman with cgroup v2",
    });
    const argv = (await readFile(state.argvLog, "utf8")).split("\n");
    expect(argv).toContain("--image-volume=ignore");
    expect(argv).toContain("--entrypoint");
    expect(argv).toContain("--init");
    expect(argv).toContain("/proc/self/uid_map");
    expect(argv).toContain("/proc/self/gid_map");
    expect(argv).toContain("/proc/self/status");
    expect(argv).toContain("/proc/1/comm");
    expect(argv).toContain("cell-probe-fake-probe");
  } finally {
    await cleanup(state.root);
  }
});

// Kills: the probe reports a Podman runner available when the --init executable is missing.
test("reports a clear unavailable reason when Podman init cannot run", async () => {
  const state = await harness({ initMissing: true });
  try {
    const probe = await state.backend.probe();
    expect(probe.available).toBe(false);
    expect(probe.detail).toContain("Podman --init is unavailable");
  } finally {
    await cleanup(state.root);
  }
});

// Kills: the probe accepts any PID 1 instead of Podman's init.
test("reports unavailable when PID 1 is not Podman's init", async () => {
  const state = await harness({ initName: "sleep" });
  try {
    const probe = await state.backend.probe();
    expect(probe.available).toBe(false);
    expect(probe.detail).toContain("observed sleep");
  } finally {
    await cleanup(state.root);
  }
});

// Kills: invocation cleanup can signal PID 1, PID 1's group, or the management process group.
test("cleanup script filters protected process ids and groups before signalling", async () => {
  const source = await readFile(new URL("../../src/linux/cleanup.ts", import.meta.url), "utf8");
  expect(source).toContain('[ "$pid" = 1 ] && continue');
  expect(source).toContain('[ "$process_group" = 1 ] && continue');
  expect(source).toContain('[ "$process_group" = "$management_group" ] && continue');
  expect(source).toContain('case "$1" in Z) continue ;; esac');
});

// Kills: the probe accepts an extra mount, a writable dependency mount, tmpfs option drift, or a substring security option.
test("probe rejects mount and security inspection drift", async () => {
  for (const badInspection of [
    "dependency-rw",
    "extra-mount",
    "tmpfs-option",
    "security-opt-substring",
  ] as const) {
    const state = await harness({ badInspection });
    try {
      const probe = await state.backend.probe();
      expect(probe.available).toBe(false);
      expect(probe.detail).toContain("probe ");
    } finally {
      await cleanup(state.root);
    }
  }
});

// Kills: probe failures lose the specific network, read-only filesystem, user, or resource limit that drifted.
test("reports the first failed container isolation check", async () => {
  const expected = new Map([
    ["network", "probe network: observed bridge, expected none"],
    ["readonly", "probe read-only rootfs: observed false, expected true"],
    ["user", "probe user: observed 0:0, expected 1000:1000"],
    ["memory", "probe memory limit: observed 1073741823, expected 1073741824"],
  ] as const);
  for (const [badInspection, detail] of expected) {
    const state = await harness({ badInspection });
    try {
      expect(await state.backend.probe()).toEqual({ available: false, detail });
    } finally {
      await cleanup(state.root);
    }
  }
});

// Kills: the backend reports ready when the runner has no delegated pids controller.
test("reports missing delegated resource controllers as unavailable", async () => {
  const state = await harness({ missingPidsController: true });
  try {
    expect(await state.backend.probe()).toEqual({
      available: false,
      detail: "Podman cgroup v2 controllers are not delegated: pids",
    });
  } finally {
    await cleanup(state.root);
  }
});

// Kills: the backend offers a runner whose Podman cgroup manager cannot use the delegated user bus.
test("reports a non-systemd Podman cgroup manager as unavailable", async () => {
  const state = await harness({ nonSystemdCgroupManager: true });
  try {
    expect(await state.backend.probe()).toEqual({
      available: false,
      detail: "Podman requires the systemd cgroup manager",
    });
  } finally {
    await cleanup(state.root);
  }
});
