import { expect, test } from "bun:test";

import { cancelPending, completedInvocations } from "#linux-invocation-state";

type Invocation = Parameters<typeof cancelPending>[2];

function invocation(overrides: Partial<Invocation> = {}): Invocation {
  return {
    generation: Symbol("generation"),
    kind: "check",
    wasLaunched: false,
    state: "pending",
    ...overrides,
  };
}

// Kills: keeping ids that never launched after a whole-unit reap, or leaving compacted ids open
// to a targeted stop.
test("a reap keeps only launched ids, each as a cleaned exit", () => {
  const launched = invocation({ wasLaunched: true, state: "exited", collected: true });
  const compacted = completedInvocations([
    ["launched", launched],
    ["never", invocation({ state: "cancelled" })],
  ]);
  expect([...compacted]).toEqual([
    [
      "launched",
      {
        generation: launched.generation,
        kind: "check",
        wasLaunched: true,
        state: "exited",
        cleaned: true,
      },
    ],
  ]);
});

// Kills: cancelling an invocation that already launched, or removing another invocation's
// registration under the same id.
test("cancelling removes only the pending invocation's own registration", () => {
  const launched = invocation({ wasLaunched: true, state: "launched" });
  const entries = new Map([["exec", launched]]);
  cancelPending(entries, "exec", launched);
  expect(launched.state).toBe("launched");
  const stale = invocation();
  cancelPending(entries, "exec", stale);
  expect(stale.state).toBe("cancelled");
  expect(entries.get("exec")).toBe(launched);
  const pending = invocation();
  entries.set("exec", pending);
  cancelPending(entries, "exec", pending);
  expect(pending.state).toBe("cancelled");
  expect(entries.has("exec")).toBe(false);
});
