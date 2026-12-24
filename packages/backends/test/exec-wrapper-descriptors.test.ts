import { expect, test } from "bun:test";

import { EXEC_WRAPPER } from "../src/linux/exec-wrapper.js";
import { runPodmanProcess } from "../src/linux/process.js";

const probe = (fd: number): string =>
  `if (: <&${String(fd)}) 2>/dev/null; then echo "fd${String(fd)}:open"; else echo "fd${String(fd)}:closed"; fi`;

// Kills: dropping either descriptor close from the workload's redirections.
test("the workload runs with descriptors 3 and 4 closed", async () => {
  // The outer shell stands in for the wrapper's own memory.peak handle by opening fd 4 itself.
  const result = await runPodmanProcess({
    argv: [
      "/bin/sh",
      "-c",
      'exec 4</dev/null; exec "$@"',
      "outer",
      "/bin/sh",
      "-c",
      EXEC_WRAPPER,
      "cell-exec",
      "marker",
      "",
      "/bin/sh",
      "-c",
      `${probe(3)}; ${probe(4)}`,
    ],
    env: {},
  });
  const lines = new TextDecoder().decode(result.stdout).trim().split("\n");
  expect(lines).toEqual(["fd3:closed", "fd4:closed"]);
});

// Kills: starting the workload when the wrapper cannot read its own cgroup (on a host without
// /proc, such as macOS), or before its process has joined the named leaf (on Linux).
test("the wrapper never starts a workload outside its leaf", async () => {
  const result = await runPodmanProcess({
    argv: [
      "/bin/sh",
      "-c",
      EXEC_WRAPPER,
      "cell-exec",
      "marker",
      "invoke-never-joined",
      "/bin/sh",
      "-c",
      "echo workload-ran",
    ],
    env: {},
    timeoutMs: 20_000,
  });
  expect(result.code).toBe(125);
  expect(new TextDecoder().decode(result.stdout)).not.toContain("workload-ran");
}, 30_000);
