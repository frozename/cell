import { backendsForPlatform } from "@cell/backends";
import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { LinuxContainerBackend } from "#linux-backend";

import {
  argumentLogged,
  cleanup,
  harness,
  image,
  limits,
  rejectionReason,
  scratchChecksLogged,
} from "./harness.js";

// Kills: backend callers can choose an arbitrary workspace path or reuse a lease directory, or a
// refused createUnit deletes the workspace a previous call left behind.
test("derives a fresh workspace from the lease id and refuses an existing directory", async () => {
  const state = await harness();
  const workspace = join(state.root, "workspaces", "unit-derived");
  try {
    await state.backend.createUnit({ leaseId: "unit-derived", kind: "check", limits, image });
    expect((await stat(workspace)).isDirectory()).toBe(true);
    await writeFile(join(workspace, "keep.txt"), "live tree");
    expect(
      await rejectionReason(
        state.backend.createUnit({ leaseId: "unit-derived", kind: "check", limits, image }),
      ),
    ).toContain("workspace directory could not be created");
    // The refused second call created nothing, so it removes nothing: the workspace belongs to
    // the first unit, and a cleanup rm -rf here would delete a live tree.
    expect(await readFile(join(workspace, "keep.txt"), "utf8")).toBe("live tree");
    const argv = (await readFile(state.argvLog, "utf8")).trimEnd().split("\n");
    expect(argv.some((line) => line.includes("unshare"))).toBe(false);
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
    expect(argv).not.toContain("--tmpfs");
    expect(argv).toContain("--read-only-tmpfs=false");
    expect(argv).toContain(
      "type=volume,source=cell-unit-flags-tmp,destination=/tmp,rw,noexec,nosuid,nodev,U=true",
    );
    expect(argv).toContain(
      "type=volume,source=cell-unit-flags-home,destination=/home/sandbox,rw,noexec,nosuid,nodev,U=true",
    );
    // Both tmpfs volumes are created, under the unit's name, before the unit itself.
    expect(argv).toContain("o=uid=0,gid=0,mode=1777,noexec,nosuid,nodev");
    expect(argv.indexOf("o=uid=0,gid=0,mode=0700,noexec,nosuid,nodev")).toBeLessThan(
      argv.indexOf("--name"),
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
      execId: "argv-inv",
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
    expect(argv).toContain("SANDBOX_INVOCATION");
    const envFileIndex = argv.indexOf("--env-file");
    expect(envFileIndex).toBeGreaterThanOrEqual(0);
    expect(await readFile(state.envFileLog, "utf8")).toBe("CI=approved-value\n");
    expect(await Bun.file(argv[envFileIndex + 1] ?? "").exists()).toBe(false);
    expect(environment.sort()).toEqual(
      [
        `CONTAINERS_CONF=${join(state.root, "podman", "containers.conf")}`,
        `HOME=${join(state.root, "podman", "home")}`,
        `XDG_CONFIG_HOME=${join(state.root, "podman", "config")}`,
        "DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/2000/bus",
        `SANDBOX_INVOCATION=cell-exec-${createHash("sha256").update("argv-inv").digest("hex")}`,
        "PATH=/usr/bin:/bin",
        "XDG_RUNTIME_DIR=/run/user/2000",
      ].sort(),
    );
    expect((await readFile(state.stdinLog)).toString("hex")).toBe("00ff41");
  } finally {
    await cleanup(state.root);
  }
});

// Kills: the production shell wrapper redirects background command stdin to /dev/null.
test("production wrapper forwards inline stdin to a background command", async () => {
  const state = await harness();
  try {
    await state.backend.execUnit({
      leaseId: "wrapper",
      execId: "wrapper-inv",
      argv: ["cat"],
      cwd: ".",
      env: {},
      stdin: new TextEncoder().encode("first\nsecond\n"),
      limits,
      signal: new AbortController().signal,
    });
    const args = (await readFile(state.argvLog, "utf8")).trimEnd().split("\n");
    const wrapper = args[args.indexOf("-c") + 1] ?? "";
    const payload = new TextEncoder().encode("first\nsecond\n");
    const child = Bun.spawn({
      cmd: ["/bin/sh", "-c", wrapper, "cell-exec", "marker", "/bin/cat"],
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
    });
    await child.stdin.write(payload);
    await child.stdin.end();
    const [output, code] = await Promise.all([
      new Response(child.stdout).arrayBuffer(),
      child.exited,
    ]);
    expect(new Uint8Array(output)).toEqual(payload);
    expect(code).toBe(0);
  } finally {
    await cleanup(state.root);
  }
});

// Kills: the production wrapper waits indefinitely for an escaped holder of its stdout FIFO.
test("production wrapper exits with the primary status when a background holder keeps output open", async () => {
  const state = await harness();
  try {
    await state.backend.execUnit({
      leaseId: "wrapper-holder",
      execId: "holder-inv",
      argv: ["returns-first"],
      cwd: ".",
      env: {},
      stdin: null,
      limits,
      signal: new AbortController().signal,
    });
    const args = (await readFile(state.argvLog, "utf8")).trimEnd().split("\n");
    const wrapper = args[args.indexOf("-c") + 1] ?? "";
    const holderPidFile = join(state.root, "holder.pid");
    const startedAt = Date.now();
    const child = Bun.spawn({
      cmd: [
        "/bin/sh",
        "-c",
        wrapper,
        "cell-exec",
        "marker",
        "/bin/sh",
        "-c",
        'sleep 5 & echo $! > "$1"; echo primary; exit 7',
        "holder",
        holderPidFile,
      ],
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr, code] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    expect(Date.now() - startedAt).toBeLessThan(2_000);
    expect(code).toBe(7);
    expect(stdout).toContain("primary");
    expect(stderr).toContain("streams-closed");
    const holderPid = (await readFile(holderPidFile, "utf8")).trim();
    await Bun.spawn({ cmd: ["/bin/kill", holderPid], stdout: "ignore", stderr: "ignore" }).exited;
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
      execId: "closed-inv",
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
      execId: "writer-inv",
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
      execId: "reap-inv",
      argv: ["check"],
      cwd: ".",
      env: {},
      stdin: null,
      limits,
      signal: new AbortController().signal,
    });
    expect(result.code).toBe(0);
    // The reap stops and starts the unit; the restarted unit's scratch check follows the start.
    const argv = (await readFile(state.argvLog, "utf8")).trimEnd().split("\n");
    expect(argv.slice(-10)).toEqual([
      "stop",
      "--time",
      "0",
      "cell-unit-reap",
      ...argv.slice(-6, -2),
      "start",
      "cell-unit-reap",
    ]);
    const checked = await scratchChecksLogged(state.callLog, 2);
    expect(checked.lastIndexOf("cell-scratch-check")).toBeGreaterThan(checked.lastIndexOf("start"));
    expect(await state.backend.killUnit("unit-reap")).toBe(true);
  } finally {
    await cleanup(state.root);
  }
});

// Kills: check cleanup can exceed its deadline while the backend returns the command result and reuses the lease.
test("retires a check lease when bounded reap cleanup times out", async () => {
  const state = await harness({ slowReap: true });
  try {
    await state.backend.createUnit({ leaseId: "unit-slow-reap", kind: "check", limits, image });
    await state.backend.startUnit("unit-slow-reap");
    const args = {
      leaseId: "unit-slow-reap",
      execId: "slow-reap-inv",
      argv: ["check"] as const,
      cwd: ".",
      env: {},
      stdin: null,
      limits,
      signal: new AbortController().signal,
    };
    expect(await rejectionReason(state.backend.execUnit(args))).toContain("slot must be retired");
    expect(await rejectionReason(state.backend.execUnit(args))).toContain("slot must be retired");
  } finally {
    await cleanup(state.root);
  }
});

// Kills: terminal timeout can return its timeout result while invocation cleanup is still running.
test("retires a terminal lease when bounded invocation cleanup times out", async () => {
  const state = await harness({
    slowStopInvocation: true,
    backgroundWriter: true,
    delaySeconds: 3,
  });
  try {
    await state.backend.createUnit({ leaseId: "unit-slow-stop", kind: "terminal", limits, image });
    await state.backend.startUnit("unit-slow-stop");
    const result = state.backend.execUnit({
      leaseId: "unit-slow-stop",
      execId: "slow-stop-inv",
      argv: ["sleep-long"],
      cwd: ".",
      env: {},
      stdin: null,
      limits,
      signal: new AbortController().signal,
    });
    expect(await rejectionReason(result)).toContain("slot must be retired");
    expect(
      await rejectionReason(
        state.backend.execUnit({
          leaseId: "unit-slow-stop",
          execId: "slow-stop-two",
          argv: ["check"],
          cwd: ".",
          env: {},
          stdin: null,
          limits,
          signal: new AbortController().signal,
        }),
      ),
    ).toContain("slot must be retired");
  } finally {
    await cleanup(state.root);
  }
});

// Kills: a host-affecting envAllowlist entry is accepted at backend construction.
test("refuses a host-affecting command environment allowlist at startup", async () => {
  const keys = [
    "LD_PRELOAD",
    "DYLD_INSERT_LIBRARIES",
    "PATH",
    "HOME",
    "TMPDIR",
    "XDG_CONFIG_HOME",
    "CONTAINERS_CONF",
    "CONTAINER_HOST",
    "PODMAN_CONNECTIONS_CONF",
    "DBUS_SESSION_BUS_ADDRESS",
    "BASH_ENV",
    "ENV",
    "SHELL",
    "IFS",
    "SANDBOX_INVOCATION",
    "STORAGE_OPTS",
    "HTTPS_PROXY",
  ];
  for (const key of keys) {
    expect(await rejectionReason(harness({ envAllowlist: ["CI", key] }))).toContain(
      "invalid command environment allowlist",
    );
  }
});

// Kills: the per-exec allowlist check accepts a name the operator never allowed.
test("rejects a client environment key outside the allowlist", async () => {
  const state = await harness({ envAllowlist: ["CI"] });
  try {
    expect(
      await rejectionReason(
        state.backend.execUnit({
          leaseId: "unit-no-env",
          execId: "no-env-inv",
          argv: ["tool"],
          cwd: ".",
          env: { NOT_ALLOWLISTED: "blocked" },
          stdin: null,
          limits,
          signal: new AbortController().signal,
        }),
      ),
    ).toContain("invalid command environment or arguments");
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
      execId: "status-inv",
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
      execId: "abort-inv",
      argv: ["sleep-long"],
      cwd: ".",
      env: {},
      stdin: null,
      limits,
      signal: abort.signal,
    });
    // Abort only once the fake Podman has recorded the launched exec: a fixed timer can fire
    // before the invocation starts, and Bun.spawn then rejects with an AbortError.
    await Promise.race([argumentLogged(state.argvLog, "sleep-long"), execution]);
    abort.abort();
    await execution;
    const argv = (await readFile(state.argvLog, "utf8")).trimEnd().split("\n");
    expect(argv).toContain("cell-reap");
    expect(argv).toContain(`cell-exec-${createHash("sha256").update("abort-inv").digest("hex")}`);
    expect(argv.some((argument) => argument.includes('members=""'))).toBe(true);
    expect(argv.some((argument) => argument.includes("parent=$2"))).toBe(true);
    expect(argv.some((argument) => argument.endsWith("exit 0"))).toBe(true);
    expect(argv).not.toContain("stop");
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
      execId: "retire-inv",
      argv: ["sleep-long"],
      cwd: ".",
      env: {},
      stdin: null,
      limits,
      signal: abort.signal,
    });
    await Promise.race([argumentLogged(state.argvLog, "sleep-long"), execution]);
    abort.abort();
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
      execId: "output-inv",
      argv: ["tool"],
      cwd: "nested/project",
      env: {},
      stdin: null,
      limits,
      signal: new AbortController().signal,
    });
    const timed = await state.backend.execUnit({
      leaseId: "unit-timeout",
      execId: "timeout-inv",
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

// Kills: an empty image allowlist probes as available, or an explicitly empty env allowlist is mislabelled as unconfigured.
test("labels an empty image allowlist as unavailable in the probe reason", async () => {
  const [defaultBackend] = backendsForPlatform("linux", { imageAllowlist: [], envAllowlist: [] });
  expect(await defaultBackend?.probe()).toEqual({
    available: false,
    detail: "no images are allowlisted",
  });
  const emptyImages = await harness({ imageAllowlist: [] });
  try {
    expect(await emptyImages.backend.probe()).toEqual({
      available: false,
      detail: "no images are allowlisted",
    });
  } finally {
    await cleanup(emptyImages.root);
  }
  const denyAll = await harness({ envAllowlist: [] });
  try {
    const probe = await denyAll.backend.probe();
    expect(probe.available, probe.detail).toBe(true);
  } finally {
    await cleanup(denyAll.root);
  }
});

// Kills: linuxBackends derives workspace, dependency, and Podman paths from the ambient state root instead of an overridden root.
test("derives backend paths from an overridden state root", async () => {
  const root = await mkdtemp(join(tmpdir(), "cell-podman-root-override-"));
  const argvLog = join(root, "argv.log");
  const podmanPath = join(root, "podman-fake");
  try {
    await mkdir(join(root, "workspaces"));
    await mkdir(join(root, "dependencies"));
    await writeFile(podmanPath, `#!/bin/sh\n/usr/bin/printf '%s\\n' "$@" >> '${argvLog}'\n`);
    await chmod(podmanPath, 0o755);
    const [backend] = backendsForPlatform("linux", {
      root,
      podmanPath,
      imageAllowlist: [image],
      envAllowlist: [],
    });
    if (!(backend instanceof LinuxContainerBackend))
      throw new Error("linux dispatch offered no container backend");
    await backend.createUnit({ leaseId: "unit-root", kind: "check", limits, image });
    const argv = (await readFile(argvLog, "utf8")).trimEnd().split("\n");
    expect(argv).toContain("--root");
    expect(argv[argv.indexOf("--root") + 1]).toBe(join(root, "podman", "root"));
    expect(argv).toContain(`${join(root, "workspaces", "unit-root")}:/workspace:U,nosuid,nodev`);
    expect(argv).toContain(`${join(root, "dependencies")}:/workspace/node_modules:ro,nosuid,nodev`);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
