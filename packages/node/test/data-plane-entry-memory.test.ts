import { expect, test } from "bun:test";

import type { DataPlaneVerbHandlers } from "../src/index.js";

import { reserveEntries, reserveSyncBody } from "../src/data-plane/body-budget.js";
import { encode, exchange, lease, line, token } from "./data-plane-fixtures.js";

const block = 512;
const headerCost = 1536;

function put(target: Uint8Array, offset: number, value: string): void {
  target.set(encode(value), offset);
}

function writeHeader(target: Uint8Array, name: string, type: string, size: number): void {
  put(target, 0, name);
  put(target, 100, "0000644\0");
  put(target, 124, `${size.toString(8).padStart(11, "0")}\0`);
  put(target, 136, "00000000000\0");
  put(target, 148, " ".repeat(8));
  put(target, 156, type);
  put(target, 257, "ustar\0" + "00");
  const sum = target.reduce((total, byte) => total + byte, 0);
  put(target, 148, `${sum.toString(8).padStart(7, "0")}\0`);
}

const record = "13 mtime=1.5\n";
/** Empty files, each with an extended header, as a writer sends times below a second. */
function archive(count: number): Uint8Array {
  const body = new Uint8Array((3 * count + 2) * block);
  for (let index = 0; index < count; index += 1) {
    const member = body.subarray(3 * index * block, 3 * (index + 1) * block);
    writeHeader(member.subarray(0, block), "pax", "x", record.length);
    put(member, block, record);
    writeHeader(member.subarray(2 * block), `file-${String(index)}`, "0", 0);
  }
  return body;
}
const memoryOf = (count: number): number => count * (2 * headerCost + 2 * record.length);

const served: Partial<DataPlaneVerbHandlers> = {
  structured: () => Promise.resolve({ ok: true, reply: { applied: 0, bytes: 0 } }),
};
const upload = (body: Uint8Array): Parameters<typeof exchange>[0] => ({
  command: "sync-apply",
  chunks: [encode(line("sync-apply", { planId: "plan", bytes: body.length })), body],
  handlers: served,
});

const small = archive(8);
const need = small.length + memoryOf(8);

/** Whether nothing of a budget of `need` bytes is held any more. */
function allFree(): boolean {
  const release = reserveSyncBody("probe", "client-a", need, need, need);
  release?.();
  return release !== undefined;
}

// Kills: counting only an archive's bytes and not what its entries and extended headers take, or
// another refusal than the one of a body that finds no room; or keeping a refused request's part.
test.each(["bodyBudgetBytes", "bodyBudgetPerClientBytes"])(
  "an archive's entries count against %s",
  async (key) => {
    const roomy = { bodyBudgetBytes: 2 * need };
    const refused = await exchange({ ...upload(small), ...roomy, [key]: need - 1 });
    expect(refused.stderr).toStartWith("@@SANDBOX-ERR unavailable ");
    expect(refused.stderr).toContain("Sync body capacity unavailable");
    expect(refused.calls).not.toContain("handle sync-apply");
    expect(allFree()).toBe(true);
    const fits = await exchange({ ...upload(small), ...roomy, [key]: need });
    expect(fits.calls).toContain("handle sync-apply");
    expect(fits.sshExit).toBe(0);
    expect(allFree()).toBe(true);
  },
);

// Kills: giving the entries' memory back once the archive is parsed, while its apply holds them.
test("an apply holds the memory of its entries until it has ended", async () => {
  let held: boolean | undefined;
  await exchange({
    ...upload(small),
    bodyBudgetBytes: need,
    handlers: {
      structured: (): ReturnType<DataPlaneVerbHandlers["structured"]> => {
        const more = reserveSyncBody("lease-2", "client-a", 1, need, need);
        held = more === undefined;
        more?.();
        return Promise.resolve({ ok: true, reply: { applied: 8, bytes: small.length } });
      },
    },
  });
  expect(held).toBe(true);
  expect(allFree()).toBe(true);
});

// Kills: leaking the entries' memory when the archive is malformed, the lease ends or the apply
// fails.
test("entries' memory is given back however the request ends", async () => {
  const malformed = small.slice();
  malformed.fill(1, malformed.length - block);
  const budget = { bodyBudgetBytes: need };
  await exchange({ ...upload(malformed), ...budget });
  expect(allFree()).toBe(true);
  await exchange({ ...upload(small), ...budget, admissionRecord: { ...lease, state: "released" } });
  expect(allFree()).toBe(true);
  const failing: typeof served = {
    structured: () => Promise.reject(new Error("apply failed")),
  };
  expect((await exchange({ ...upload(small), ...budget, handlers: failing })).sshExit).toBe(69);
  expect(allFree()).toBe(true);
});

// Kills: defaults that refuse an honest archive of the most entries, each with an extended header.
test("a full archive fits the default budgets", async () => {
  const result = await exchange(upload(archive(100_000)));
  expect(result.stderr).toBe("");
  expect(result.calls).toContain("handle sync-apply");
}, 60_000);

// Kills: a refused request keeping what it holds until it has unwound, so that two archives which
// do not fit together are both refused; or one waiting for the other's room.
test("of two archives that do not fit together one goes on", () => {
  const limits = [100, 100] as const;
  const releases = [
    reserveSyncBody("lease-1", "client", 30, ...limits, 10),
    reserveSyncBody("lease-2", "client", 30, ...limits, 10),
  ];
  expect(releases).not.toContain(undefined);
  expect(reserveEntries("lease-1", "client", 10, ...limits)).toBe(true);
  expect(reserveEntries("lease-2", "client", 10, ...limits)).toBe(true);
  expect(reserveEntries("lease-1", "client", 10, ...limits)).toBe(false);
  // Neither release has run, and the whole budget is there for the second.
  expect(reserveEntries("lease-2", "client", 50, ...limits)).toBe(true);
  expect(reserveEntries("lease-2", "client", 1, ...limits)).toBe(false);
  for (const release of releases) release?.();
  const whole = reserveSyncBody("lease-3", "client", 100, ...limits);
  expect(whole).toBeDefined();
  whole?.();
  expect(reserveSyncBody("lease-3", "client", 101, ...limits)).toBeUndefined();
});

// Kills: giving a refused request's bytes back a second time when it ends, which leaves the node
// more than its budget for everyone after it.
test("the budget is no larger after a refused request has ended", () => {
  const perClient = 1000;
  const release = reserveSyncBody("lease-1", "client", 30, 100, perClient, 10);
  expect(reserveEntries("lease-1", "client", 61, 100, perClient)).toBe(false);
  release?.();
  expect(reserveSyncBody("lease-2", "client", 101, 100, perClient)).toBeUndefined();
  const whole = reserveSyncBody("lease-2", "client", 100, 100, perClient);
  expect(whole).toBeDefined();
  whole?.();
});

// Kills: two uploads that wait on each other's memory, or that are both refused although one fits.
test("of two uploads that do not fit together one is refused at once and one is served", async () => {
  const body = archive(400);
  const budget = 2 * body.length + memoryOf(600);
  const refused = Promise.withResolvers<undefined>();
  const uploads = ["b", "c"].map(async (letter) => {
    const id = letter.repeat(32);
    const args = { planId: "plan", bytes: body.length };
    const result = await exchange({
      ...upload(body),
      chunks: [encode(line("sync-apply", args, token({ leaseId: id }))), body],
      record: { ...lease, id },
      bodyBudgetBytes: budget,
      handlers: {
        structured: async (): ReturnType<DataPlaneVerbHandlers["structured"]> => {
          await refused.promise;
          return { ok: true, reply: { applied: 400, bytes: body.length } };
        },
      },
    });
    if (result.sshExit !== 0) refused.resolve(undefined);
    return result.sshExit;
  });
  expect((await Promise.all(uploads)).toSorted((a, b) => a - b)).toEqual([0, 69]);
  expect(allFree()).toBe(true);
});
