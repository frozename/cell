import { expect, test } from "bun:test";

import { forwardHelperTimings, helperTimingEnv } from "./compiled-host.js";

// Kills: a host subprocess started without the timing opt-in while this process has it, or with it while this process does not.
test("the timing opt-in reaches a host subprocess only when this process has it", () => {
  expect(helperTimingEnv({ CELL_HELPER_TIMINGS: "1" })).toEqual({ CELL_HELPER_TIMINGS: "1" });
  expect(helperTimingEnv({})).toEqual({});
  expect(helperTimingEnv({ CELL_HELPER_TIMINGS: "0" })).toEqual({});
});

// Kills: a host subprocess's timing lines left in its captured stderr, where the CI capture never sees them, or its other stderr forwarded with them.
test("only the timing lines of a host subprocess are forwarded", () => {
  const written: string[] = [];
  forwardHelperTimings(
    ["boot", 'HELPER_TIMING_JSON {"a":1}', 'noise HELPER_TIMING_JSON {"b":2}', "done", ""].join(
      "\n",
    ),
    (line) => written.push(line),
  );
  expect(written).toEqual(['HELPER_TIMING_JSON {"a":1}', 'HELPER_TIMING_JSON {"b":2}']);
});
