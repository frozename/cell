import { MAX_TRANSFER_BYTES } from "@cell/contract";
import { expect, test } from "bun:test";

import type { DataPlaneVerbHandlers } from "../src/index.js";

import { reserveSyncBody } from "../src/data-plane/body-budget.js";
import { encode, exchange, line } from "./data-plane-fixtures.js";

const tar = new Uint8Array(1024);
const served: Partial<DataPlaneVerbHandlers> = {
  structured: () => Promise.resolve({ ok: true, reply: { applied: 0, bytes: tar.length } }),
};
const request = {
  command: "sync-apply",
  chunks: [encode(line("sync-apply", { planId: "plan", bytes: tar.length })), tar],
  bodyBudgetBytes: tar.length,
};

function expectRefusedBeforeBody(result: Awaited<ReturnType<typeof exchange>>, code: string): void {
  expect(result.stderr).toStartWith(`@@SANDBOX-ERR ${code} `);
  expect(result.stdout).toBe("");
  expect(result.pulls).toBe(1);
  expect(result.calls.some((call) => call.startsWith("handle ") || call.startsWith("begin "))).toBe(
    false,
  );
}

// Kills: reading the sync body before checking that the planId names a plan this lease can still apply, or holding budget for a refused plan.
test("an unknown planId is refused before the body is read and holds no budget", async () => {
  expectRefusedBeforeBody(await exchange({ ...request, plans: ["other"] }), "reject");
  const next = await exchange({ ...request, handlers: served });
  expect(next.sshExit).toBe(0);
  expect(next.calls).toContain("handle sync-apply");
});

// Kills: reading the sync body before checking that the workspace could be admitted.
test("an unavailable workspace is refused before the body is read", async () => {
  expectRefusedBeforeBody(await exchange({ ...request, busy: true }), "unavailable");
});

// Kills: dropping the authoritative admission after the body, trusting the early check alone.
test("admission still runs after the body once the early check passes", async () => {
  const result = await exchange({ ...request, handlers: served });
  expect(result.calls).toContain("precheck");
  expect(result.calls).toContain("begin false true");
  expect(result.calls.indexOf("precheck")).toBeLessThan(result.calls.indexOf("begin false true"));
});

// Kills: reserving a body without the bytes its apply takes from the content store, so a client
// uploads it in full only to be refused; or refusing it when both parts fit exactly.
test("a body whose apply finds no room for its supplied bytes is refused before it is read", async () => {
  const supplied = { ...request, suppliedMemory: 100 };
  expectRefusedBeforeBody(await exchange(supplied), "unavailable");
  const fits = { ...supplied, bodyBudgetBytes: tar.length + 100, handlers: served };
  expect((await exchange(fits)).sshExit).toBe(0);
  // Neither the refused request nor the served one keeps any of the budget.
  expect((await exchange(fits)).sshExit).toBe(0);
});

// Kills: exempting a client's first reservation from an explicit per-client cap.
test("an explicit per-client cap binds the first reservation", async () => {
  const roomy = { ...request, bodyBudgetBytes: 4 * tar.length };
  expectRefusedBeforeBody(
    await exchange({ ...roomy, bodyBudgetPerClientBytes: tar.length - 1 }),
    "unavailable",
  );
  const exact = await exchange({
    ...roomy,
    bodyBudgetPerClientBytes: tar.length,
    handlers: served,
  });
  expect(exact.calls).toContain("handle sync-apply");
});

// Kills: a first reservation above the explicit cap being admitted, or a cap that counts only later reservations.
test("a client's reservations never exceed an explicit cap, first included", () => {
  expect(reserveSyncBody("lease-1", "client", 151, 1000, 150)).toBeUndefined();
  const first = reserveSyncBody("lease-1", "client", 100, 1000, 150);
  try {
    expect(first).toBeDefined();
    expect(reserveSyncBody("lease-2", "client", 100, 1000, 150)).toBeUndefined();
  } finally {
    first?.();
  }
});

// Kills: a default share that admits a second body from the same client, or one below a maximal single upload.
// The 1 GiB budget (half equals MAX_TRANSFER_BYTES) pins the second-body refusal; the 600 MiB budget
// discriminates the new default, since half of it is below MAX_TRANSFER_BYTES and only the min(budget, MAX) term admits the upload.
test("the default share fits one maximal upload and stops a second concurrent body", () => {
  const budget = 1024 * 1024 * 1024;
  const first = reserveSyncBody("lease-1", "client", MAX_TRANSFER_BYTES, budget);
  try {
    expect(first).toBeDefined();
    expect(reserveSyncBody("lease-2", "client", 1, budget)).toBeUndefined();
    const other = reserveSyncBody("lease-3", "other", 1, budget);
    expect(other).toBeDefined();
    other?.();
  } finally {
    first?.();
  }
  const small = 600 * 1024 * 1024;
  const single = reserveSyncBody("lease-4", "client", MAX_TRANSFER_BYTES, small);
  expect(single).toBeDefined();
  single?.();
});

// Kills: a default share capped at one maximal upload, ignoring half of a budget larger than two of them.
test("the default share is half of a budget that holds more than two maximal uploads", () => {
  const budget = 4 * MAX_TRANSFER_BYTES;
  const first = reserveSyncBody("lease-1", "client", MAX_TRANSFER_BYTES, budget);
  const second = reserveSyncBody("lease-2", "client", MAX_TRANSFER_BYTES, budget);
  try {
    expect(first).toBeDefined();
    expect(second).toBeDefined();
    expect(reserveSyncBody("lease-3", "client", 1, budget)).toBeUndefined();
  } finally {
    first?.();
    second?.();
  }
});

// Kills: prechecking sync-apply as if it needed a ready workspace, which would refuse a lease's first sync.
test("the first sync-apply into a workspace that is not ready yet passes the early check", async () => {
  const result = await exchange({ ...request, ready: false, handlers: served });
  expect(result.sshExit).toBe(0);
  expect(result.calls).toContain("handle sync-apply");
});
