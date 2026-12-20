import { expect, test } from "bun:test";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { scratchBarrier } from "../linux-real/scratch-barrier.js";
import { rejectionReason } from "./harness.js";

async function fixture(body: string): Promise<{
  readonly barrier: ReturnType<typeof scratchBarrier>;
  readonly log: string;
}> {
  const dir = await mkdtemp(join(tmpdir(), "cell-scratch-barrier-"));
  const real = join(dir, "real-podman");
  await writeFile(real, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  const barrier = scratchBarrier(dir, "barrier", real);
  await barrier.install();
  return { barrier, log: join(dir, "barrier.log") };
}

async function podman(path: string, args: readonly string[]): Promise<number> {
  const child = Bun.spawn({ cmd: [path, ...args], stdout: "ignore", stderr: "ignore" });
  return await child.exited;
}

const check = ["--root", "r", "exec", "cell-one", "/bin/sh", "-c", "script", "cell-scratch-check"];

// Kills: logging calls other than the unit's scratch-check exec, or changing the wrapped exit status.
test("the wrapper logs only scratch-check execs and keeps the exit status", async () => {
  const { barrier, log } = await fixture("exit 7");
  expect(await podman(barrier.podmanPath, ["exec", "cell-one", "sleep", "1"])).toBe(7);
  expect(await readFile(log, "utf8")).toBe("");
  expect(await podman(barrier.podmanPath, check)).toBe(7);
  expect(await readFile(log, "utf8")).toBe("begin cell-one\nfail cell-one\n");
});

// Kills: settling before the wrapped check returns, or counting another unit's checks.
test("settle waits for the check to end and ignores other units", async () => {
  const { barrier, log } = await fixture("sleep 0.3");
  const running = podman(barrier.podmanPath, check);
  await barrier.settle("cell-one", 1);
  expect(await readFile(log, "utf8")).toBe("begin cell-one\nend cell-one\n");
  expect(await running).toBe(0);
  const other = await rejectionReason(barrier.settle("cell-two", 1, 100));
  expect(other).toContain("0 begun, 0 succeeded, 0 failed, 1 expected");
});

// Kills: settling on fewer checks than the expected starts.
test("settle fails loudly when fewer checks ran than expected", async () => {
  const { barrier } = await fixture("exit 0");
  expect(await podman(barrier.podmanPath, check)).toBe(0);
  const reason = await rejectionReason(barrier.settle("cell-one", 2, 100));
  expect(reason).toContain("1 begun, 1 succeeded, 0 failed, 2 expected");
});

// Kills: counting a failed wrapped call as a completed check, or logging "end" without checking the exit status.
test("settle does not count a failed attempt", async () => {
  const { barrier, log } = await fixture("exit 3");
  expect(await podman(barrier.podmanPath, check)).toBe(3);
  expect(await readFile(log, "utf8")).toBe("begin cell-one\nfail cell-one\n");
  const reason = await rejectionReason(barrier.settle("cell-one", 1, 100));
  expect(reason).toContain("1 begun, 0 succeeded, 1 failed, 1 expected");
});

// Kills: letting a failed attempt plus its successful retry satisfy two expected starts, or ignoring the retry's success.
test("settle counts only the successful retry after a failed attempt", async () => {
  const { barrier } = await fixture(
    'f="$(dirname "$0")/attempts"\necho x >> "$f"\nn=$(wc -l < "$f")\n[ $((n)) -gt 1 ]',
  );
  expect(await podman(barrier.podmanPath, check)).toBe(1);
  expect(await podman(barrier.podmanPath, check)).toBe(0);
  const reason = await rejectionReason(barrier.settle("cell-one", 2, 100));
  expect(reason).toContain("2 begun, 1 succeeded, 1 failed, 2 expected");
  expect(await rejectionReason(barrier.settle("cell-one", 1, 100))).toBe("resolved");
});
