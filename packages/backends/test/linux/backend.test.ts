import { LinuxContainerBackend } from "@cell/backends";
import { expect, test } from "bun:test";
import { chmod, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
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
}

async function harness(
  settings: {
    readonly output?: string;
    readonly stderr?: string;
    readonly exitCode?: number;
    readonly delaySeconds?: number;
  } = {},
): Promise<Harness> {
  const root = await mkdtemp(join(tmpdir(), "cell-podman-fake-"));
  const argvLog = join(root, "argv.log");
  const envLog = join(root, "env.log");
  const stdinLog = join(root, "stdin.log");
  const fakePath = join(root, "bin", "podman");
  const storageRoot = join(root, "podman", "root");
  const runRoot = join(root, "podman", "runroot");
  const info = JSON.stringify({
    host: { security: { rootless: true }, cgroupVersion: "v2" },
    store: { graphRoot: storageRoot, runRoot },
  });
  const inspection = JSON.stringify([
    {
      Config: { User: "1000:1000" },
      EffectiveCaps: [],
      Mounts: [{ Destination: "/workspace", RW: true }],
      HostConfig: {
        Binds: ["workspace:/workspace:U,nosuid,nodev"],
        CapDrop: ["ALL"],
        NetworkMode: "none",
        UsernsMode: "private",
        Privileged: false,
        SecurityOpt: ["no-new-privileges"],
        ReadonlyRootfs: true,
      },
    },
  ]);
  const output = settings.output ?? "ok";
  const stderr = settings.stderr ?? "";
  const exitCode = settings.exitCode ?? 0;
  const script = `#!/bin/sh
/usr/bin/printf '%s\\n' "$@" >> '${argvLog}'
/usr/bin/env -0 > '${envLog}'
shift 4
case "$1" in
  info) /usr/bin/printf '%s' '${info}'; exit 0 ;;
  inspect) /usr/bin/printf '%s' '${inspection}'; exit 0 ;;
  exec)
    case "$*" in
      *uid_map*) /usr/bin/printf '0 2000 1\\n1 100000 10000\\n'; exit 0 ;;
      *gid_map*) /usr/bin/printf '0 2000 1\\n1 100000 10000\\n'; exit 0 ;;
    esac
    case "$*" in
      *sleep-long*) ${settings.delaySeconds === undefined ? ":" : `/bin/sleep ${String(settings.delaySeconds)}`} ;;
    esac
    /usr/bin/printf '%s' '${output}'
    /usr/bin/printf '%s' '${stderr}' >&2
    /bin/cat > '${stdinLog}'
    exit ${String(exitCode)} ;;
  *) exit ${String(exitCode)} ;;
esac
`;
  await Bun.write(join(root, "fake-script"), script);
  await mkdirPath(fakePath, join(root, "bin"), join(root, "podman"));
  await Bun.spawn({
    cmd: ["/bin/mkdir", "-p", join(root, "workspaces"), join(root, "dependencies")],
    stdout: "ignore",
    stderr: "ignore",
  }).exited;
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
    envAllowlist: ["CI"],
  });
  return { backend, root, argvLog, envLog, stdinLog };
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

// Kills: a symlinked workspace component passes the default root confinement hook.
test("default workspace hook rejects symlinked path components", async () => {
  const state = await harness();
  const workspaceRoot = join(state.root, "workspaces");
  const real = join(workspaceRoot, "real");
  const link = join(workspaceRoot, "link");
  try {
    await Bun.spawn({ cmd: ["/bin/mkdir", "-p", real], stdout: "ignore", stderr: "ignore" }).exited;
    await symlink(real, link);
    const reason = await rejectionReason(
      state.backend.createUnit({
        leaseId: "unit-symlink",
        kind: "check",
        limits,
        image,
        workspace: link,
      }),
    );
    expect(reason).toContain("workspace path contains a symlink");
  } finally {
    await cleanup(state.root);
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
      workspace: join(state.root, "workspaces", "lease"),
      dependencies: join(state.root, "dependencies", "deps"),
    });
    const argv = (await readFile(state.argvLog, "utf8")).split("\n");
    expect(argv).toContain("--network=none");
    expect(argv).toContain("--pull=never");
    expect(argv).toContain("--image-volume=ignore");
    expect(argv).toContain("--read-only");
    expect(argv).toContain("--entrypoint");
    expect(argv).toContain(`${join(state.root, "workspaces", "lease")}:/workspace:U,nosuid,nodev`);
    expect(argv).toContain(
      `${join(state.root, "dependencies", "deps")}:/workspace/node_modules:ro,nosuid,nodev`,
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
    expect(argv.slice(-5)).toEqual(["CI", "cell-unit-argv", "tool", shellPayload, ";"]);
    expect(environment.sort()).toEqual(
      [
        `CI=approved-value`,
        `CONTAINERS_CONF=${join(state.root, "podman", "containers.conf")}`,
        `HOME=${join(state.root, "podman", "home")}`,
        `XDG_CONFIG_HOME=${join(state.root, "podman", "config")}`,
      ].sort(),
    );
    expect((await readFile(state.stdinLog)).toString("hex")).toBe("00ff41");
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
      workspace: join(state.root, "workspaces", "lease"),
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

// Kills: an abort only kills the local Podman client and leaves container-side work running.
test("reaps container processes on abort for terminal units", async () => {
  const state = await harness({ delaySeconds: 3 });
  try {
    await state.backend.createUnit({
      leaseId: "unit-abort",
      kind: "terminal",
      limits,
      image,
      workspace: join(state.root, "workspaces", "lease"),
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
    expect(argv.slice(-4)).toEqual(["restart", "--time", "0", "cell-unit-abort"]);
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

// Kills: the probe reports ready using host mapping data or inspection fields that production does not enforce.
test("probe validates the created auto-userns unit and production create argv", async () => {
  const state = await harness();
  try {
    expect(await state.backend.probe()).toEqual({
      available: true,
      detail: "rootless Podman with cgroup v2",
    });
    const argv = (await readFile(state.argvLog, "utf8")).split("\n");
    expect(argv).toContain("--image-volume=ignore");
    expect(argv).toContain("--entrypoint");
    expect(argv).toContain("/proc/self/uid_map");
    expect(argv).toContain("/proc/self/gid_map");
  } finally {
    await cleanup(state.root);
  }
});
