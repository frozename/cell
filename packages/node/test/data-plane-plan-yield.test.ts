import type { ManifestEntry, SyncPlanResponse } from "@cell/contract";

import { expect, test } from "bun:test";

import { encode, exchange, type ExchangeResult, line } from "./data-plane-fixtures.js";

type Request = Parameters<typeof exchange>[0];

const manifest = Array.from({ length: 20_000 }, (_, index): ManifestEntry => {
  return { path: `d${String(index)}`, type: "directory", size: 0, mtime: 0, mode: 0o755 };
});
const need = manifest.map(({ path }) => path).toSorted();
const plan: SyncPlanResponse = { planId: "plan", need, remove: [] };

interface Observed {
  readonly result: ExchangeResult;
  /** Turns of the event loop before the handler was called and after it had replied. */
  readonly before: number;
  readonly after: number;
  readonly finished: boolean[];
}

/** Plans `entries`, ending the lease in the given turn before the handler or after its reply. */
async function observe(
  end: { readonly before?: number; readonly after?: number } = {},
  reply: SyncPlanResponse = plan,
  entries: readonly unknown[] = manifest,
): Promise<Observed> {
  const lease = new AbortController();
  const turns = { before: 0, after: 0 };
  const finished: boolean[] = [];
  let phase: "after" | "before" | undefined;
  let running = true;
  const next = (): void => {
    if (!running) return;
    if (phase !== undefined) {
      turns[phase] += 1;
      if (turns[phase] === end[phase]) lease.abort();
    }
    setImmediate(next);
  };
  setImmediate(next);
  const request: Request = {
    command: "sync-plan",
    chunks: [encode(line("sync-plan", { manifest: entries }))],
    begin() {
      phase = "before";
      return {
        ok: true,
        signal: lease.signal,
        finish(ok): undefined {
          finished.push(ok);
        },
      };
    },
    handlers: {
      structured(value) {
        phase = "after";
        expect(value).toEqual({ verb: "sync-plan", args: { manifest } });
        return Promise.resolve({ ok: true, reply });
      },
    },
  };
  const result = await exchange(request);
  running = false;
  return { result, ...turns, finished };
}

// Kills: validating the manifest or the reply without a yield, or changing the bytes of the reply.
test("a large manifest and its reply are validated in turns", async () => {
  const { result, before, after, finished } = await observe();
  expect(result.sshExit).toBe(0);
  expect(result.stdout).toBe(`${JSON.stringify(plan)}\n`);
  expect(before).toBeGreaterThan(20);
  expect(after).toBeGreaterThan(10);
  expect(finished).toEqual([true]);
});

// Kills: calling the handler, or going on with the manifest, once the lease has ended.
test("a lease that ends while the manifest is validated never reaches the handler", async () => {
  const { result, before, finished } = await observe({ before: 3 });
  expect(result.stderr).toBe("@@SANDBOX-ERR lease_invalid Invalid lease@@\n");
  expect(result.stdout).toBe("");
  expect(result.calls).not.toContain("handle sync-plan");
  expect(before).toBeLessThan(6);
  expect(finished).toEqual([false]);
});

// Kills: publishing the reply, or going on with it, once the lease has ended.
test("a lease that ends while the reply is validated publishes nothing", async () => {
  const { result, after, finished } = await observe({ after: 3 });
  expect(result.stderr).toBe("@@SANDBOX-ERR lease_invalid Invalid lease@@\n");
  expect(result.stdout).toBe("");
  expect(after).toBeLessThan(6);
  expect(finished).toEqual([false]);
});

// Kills: skipping the check of the reply or of the manifest, or refusing one with another code.
test("an invalid reply and an invalid manifest are refused", async () => {
  const unsorted = await observe({}, { ...plan, need: need.toReversed() });
  expect(unsorted.result.stderr).toStartWith("@@SANDBOX-ERR unavailable ");
  expect(unsorted.result.stdout).toBe("");
  const twice = await observe({}, plan, [...manifest, manifest[0]]);
  expect(twice.result.stderr).toStartWith("@@SANDBOX-ERR reject ");
  expect(twice.result.calls).not.toContain("handle sync-plan");
});
