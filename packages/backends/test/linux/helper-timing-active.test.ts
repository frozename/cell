import { expect, test } from "bun:test";

import { helperTimingsActive, timedHelperSpawn, withHelperTimings } from "#linux-helper-timing";

// Kills: callers entering the timed path (or the pending list reading as active) with timings unset, or a spawn that stays active after it consumed its launch.
test("timings are active only between a timed argv() and its spawn", async () => {
  expect(helperTimingsActive()).toBe(false);
  const argvOf = (): string[] => ["sh", "-c", "exit 0"];
  withHelperTimings({ argv: argvOf }, "source", undefined).argv("workspace", "pending", []);
  expect(helperTimingsActive()).toBe(false);
  const timed = withHelperTimings({ argv: argvOf }, "source", () => undefined);
  const argv = timed.argv("workspace", "pending", []);
  expect(helperTimingsActive()).toBe(true);
  const child = timedHelperSpawn(argv, () =>
    Bun.spawn({ cmd: argv, stdout: "pipe", stderr: "ignore", stdin: "ignore" }),
  );
  await child.exited;
  expect(helperTimingsActive()).toBe(false);
});
