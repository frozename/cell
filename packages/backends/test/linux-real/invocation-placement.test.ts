import type { CommandResult } from "@cell/backends";

import { beforeAll, expect } from "bun:test";
import { join } from "node:path";

import { ownsProcess, readProcText } from "#linux-proc-text";

import { capturedPlacementScript } from "../linux/invocation-cgroup-fixture.js";
import { createBackendFixture, limits, podman, root } from "./backend-fixture.js";
import { linuxHost, realPodmanTest } from "./preflight.js";

const cacheRoot = join(root, "dependency-cache-invocation-placement");
const { backend, leases, setup, startLease, test } = await createBackendFixture({
  dependencyCacheRoot: cacheRoot,
});
const kernelTest = realPodmanTest(linuxHost());

beforeAll(setup, 60_000);

function run(leaseId: string, execId: string): Promise<CommandResult> {
  return backend.execUnit({
    leaseId,
    execId,
    argv: ["/bin/sh", "-c", `IFS= read -r cg < /proc/self/cgroup && printf '%s' "$cg"`],
    cwd: ".",
    env: { CI: "invocation-placement-test" },
    stdin: null,
    limits: { ...limits, timeoutS: 25 },
    signal: new AbortController().signal,
  });
}

async function shell(script: string): Promise<number> {
  return await Bun.spawn({ cmd: ["/bin/sh", "-c", script], stdout: "ignore", stderr: "ignore" })
    .exited;
}

// Kills: reading a stat field other than the kernel's task flags, so a live gate helper counts as
// exiting, or one inside do_exit is never recognised and fails placement.
kernelTest("the writer reads task state and flags from the real kernel's stat layout", async () => {
  const script = await capturedPlacementScript();
  const definitions = script.slice(0, script.indexOf('mkdir -- "$leaf"'));
  // PF_KTHREAD (0x200000) is set on kthreadd, so the same field read with that mask must match.
  const kthread = definitions.replace("$(($7 & 4))", "$(($7 & 2097152))");
  expect(kthread).not.toBe(definitions);
  expect(await shell(`${kthread} gone 2`)).toBe(0);
  expect(await shell(`${definitions} gone 2`)).not.toBe(0);
  expect(
    await shell(
      `${definitions} sleep 30 & live=$!; gone "$live" && exit 3; kill "$live"; wait "$live"; gone "$live" || exit 4; exit 0`,
    ),
  ).toBe(0);
});

// Kills: a reader that relies on a size the kernel does not report, passes its limit on a real
// record, or cannot tell the service's own process from another user's.
kernelTest("the bounded reader and the owner check hold on the real /proc", async () => {
  const long = "x".repeat(100_000);
  const child = Bun.spawn({ cmd: ["/bin/sh", "-c", "sleep 30 & wait", long], stdout: "ignore" });
  try {
    const proc = `/proc/${String(child.pid)}`;
    const cmdline = await readProcText(`${proc}/cmdline`, 4_096);
    expect(Buffer.byteLength(cmdline)).toBe(4_096);
    expect(cmdline.startsWith("/bin/sh\0-c\0sleep 30 & wait\0xxx")).toBe(true);
    expect(await readProcText(`${proc}/status`, 16_384)).toMatch(/^NSpid:\t.*\n/mu);
    expect(await ownsProcess(child.pid)).toBe(true);
    expect(await ownsProcess(1)).toBe(false);
  } finally {
    child.kill();
    await child.exited;
  }
});

// Kills: a placement that refuses an exiting gate helper, which fails one invocation of a burst.
test("repeated bursts of 32 simultaneous invocations all place in distinct leaves", async () => {
  const units = Array.from({ length: 4 }, (_, index) => `placement-burst-${String(index)}`);
  try {
    for (const lease of units) await startLease(lease, "terminal");
    const groups = new Set<string>();
    for (let round = 0; round < 3; round += 1) {
      const results = await Promise.allSettled(
        units.flatMap((lease) =>
          Array.from({ length: 8 }, (_, index) =>
            run(lease, `${lease}-${String(round)}-${String(index)}`),
          ),
        ),
      );
      for (const result of results) {
        if (result.status === "rejected") throw result.reason;
        expect(result.value.code).toBe(0);
        const group = new TextDecoder().decode(result.value.stdout);
        expect(group).toMatch(/^0::\/invoke-[0-9a-f-]+$/u);
        groups.add(group);
      }
    }
    expect(groups.size).toBe(96);
  } finally {
    for (const lease of units) {
      if (!leases.delete(lease)) continue;
      await backend.releaseUnit(lease);
      await backend.removeWorkspaceTree(lease);
    }
    await podman(["unshare", "/bin/rm", "-rf", "--one-file-system", "--", cacheRoot]);
  }
}, 240_000);
