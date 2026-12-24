import { expect, test } from "bun:test";

import {
  capturedPlacementScript,
  type CommandResult,
  commandResult,
  fixture,
  group,
  proc,
  root,
  runPlacementShell,
  runPlacementShellWithStderr,
  unitCgroup,
} from "./invocation-cgroup-fixture.js";

function causes(error: unknown): string[] {
  const messages: string[] = [];
  for (let current = error; current instanceof Error; current = current.cause)
    messages.push(current.message);
  return messages;
}

// Kills: a placement writer that exits without naming the step that refused the move.
test.each([
  ["leaf: create failed", "normal", { existingLeaf: true }],
  ["root: not in the unit cgroup", "normal", { rootGroup: "/elsewhere" }],
  ["client: exited", "normal", { client: "2147483647" }],
  ["root: start time changed", "normal", { expected: "999" }],
  ["root: move failed", "unwritable", { children: "" }],
  ["root: replaced after the move", "reuse", {}],
  ["helper: outside the unit cgroup", "live-elsewhere", {}],
  ["helper: not in the leaf", "stranded", {}],
  ["helper: cgroup unreadable", "cgroup-unreadable", { extraProcs: [33] }],
] as const)("the writer names %s on stderr", async (reason, mode, options) => {
  const result = await runPlacementShellWithStderr(await capturedPlacementScript(), mode, options);
  expect(result.code).not.toBe(0);
  expect(result.stderr).toEndWith(`cell-cgroup: ${reason}\n`);
});

// Kills: refusing placement because a gate helper was already inside do_exit, which the kernel
// skips when it migrates a process, so it stays in the unit until it becomes a zombie.
test("the writer treats a helper inside do_exit as gone", async () => {
  const result = await runPlacementShell(await capturedPlacementScript(), "exiting-unmoved");
  expect(result).toEqual({ code: 0, writes: "31\n" });
});

// Kills: treating any set task flag, rather than PF_EXITING alone, as an exiting helper.
test("the writer still refuses a live helper whose other task flags are set", async () => {
  const result = await runPlacementShellWithStderr(await capturedPlacementScript(), "flagged-live");
  expect(result.writes).toBe("31\n32\n32\n");
  expect(result.code).not.toBe(0);
  expect(result.stderr).toEndWith("cell-cgroup: helper: not in the leaf\n");
});

// Kills: dropping the cgroup command's stderr from the placement error, or not bounding it, when
// one of many simultaneous placements fails.
test("one failed placement among 32 simultaneous ones names its bounded stderr", async () => {
  const { boundary, files, onCommand } = fixture();
  const failing = "invoke-17";
  const reason = "cell-cgroup: helper: not in the leaf\n";
  onCommand.run = (request): CommandResult =>
    request.argv.includes(`${unitCgroup.path}/${failing}`)
      ? { ...commandResult(1), stderr: new TextEncoder().encode(reason + "x".repeat(10_000)) }
      : commandResult();
  const placements = Array.from({ length: 32 }, (_, index) => {
    const leafName = `invoke-${String(index)}`;
    const pid = 100 + index;
    proc(files, pid, 1, `${group}/${leafName}`);
    return boundary.place({ unitCgroup, leafName, root: { ...root, pid } });
  });
  const results = await Promise.allSettled(placements);
  const rejected = results.flatMap((result) =>
    result.status === "rejected" ? [causes(result.reason)] : [],
  );
  expect(rejected).toHaveLength(1);
  const [outer, command] = rejected[0] ?? [];
  expect(outer).toBe("invocation cgroup placement failed");
  expect(command).toStartWith(`invocation cgroup command failed with exit code 1: ${reason}`);
  expect(command?.length).toBeLessThan(4_200);
});
