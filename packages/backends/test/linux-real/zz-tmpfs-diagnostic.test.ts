import { expect } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getuid } from "node:process";

import { sandboxTmpfsMount } from "#linux-backend";

import { realPodmanGate, realPodmanTest } from "./preflight.js";

// Temporary CI diagnostic for the tmpfs volume mechanism; removed before landing.
const ready = await realPodmanGate();
const test = realPodmanTest(ready);
const image =
  "docker.io/library/redis@sha256:6b645a37f49b0546582468706b32e71a8b7fbb5ba4583d0f9e27a8004716b738";
const root = join(tmpdir(), "cell-podman-integration");

async function run(args: readonly string[]): Promise<string> {
  const uid = String(getuid?.() ?? 0);
  const child = Bun.spawn({
    cmd: [
      "/usr/bin/podman",
      "--root",
      join(root, "podman", "root"),
      "--runroot",
      `/run/user/${uid}/cell-podman`,
      ...args,
    ],
    env: {
      HOME: join(root, "podman", "home"),
      XDG_CONFIG_HOME: join(root, "podman", "config"),
      CONTAINERS_CONF: join(root, "podman", "containers.conf"),
      PATH: "/usr/bin:/bin",
      XDG_RUNTIME_DIR: `/run/user/${uid}`,
      DBUS_SESSION_BUS_ADDRESS: `unix:path=/run/user/${uid}/bus`,
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [out, err, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return `$ podman ${args.join(" ")}\n[code ${String(code)}]\n${out}\n${err
    .split("\n")
    .filter((line) => /mount|volume|tmpfs|error|Error/i.test(line))
    .join("\n")
    .slice(0, 6000)}\n`;
}

// Kills: nothing; temporary diagnostic that reports the real tmpfs volume mount state.
test("diagnostic: tmpfs volume mount", async () => {
  const mount = sandboxTmpfsMount({
    destination: "/tmp",
    mode: "1777",
    bytes: 589_824,
    inodes: 2048,
  });
  const report = [
    await run([
      "--log-level=debug",
      "create",
      "--name",
      "cell-diag",
      "--userns=auto",
      "--user=1000:1000",
      "--mount",
      mount,
      "--entrypoint",
      '["sleep","infinity"]',
      image,
    ]),
    await run(["--log-level=debug", "start", "cell-diag"]),
    await run(["volume", "ls", "--format", "json"]),
    await run(["inspect", "--format", "{{json .Mounts}}", "cell-diag"]),
    await run(["exec", "cell-diag", "cat", "/proc/self/mountinfo"]),
    await run(["exec", "cell-diag", "df", "-B1", "/tmp"]),
    await run(["exec", "cell-diag", "df", "-i", "/tmp"]),
    await run(["exec", "cell-diag", "stat", "-c", "%n %a %u %g", "/tmp"]),
    await run(["unshare", "cat", "/proc/self/mountinfo"]),
    await run(["rm", "--force", "--volumes", "--time", "0", "cell-diag"]),
    await run(["volume", "ls", "--format", "{{.Name}}"]),
  ].join("\n");
  expect(report).toBe("diagnostic");
}, 60_000);
