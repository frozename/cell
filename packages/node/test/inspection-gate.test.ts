import { SyncLeaseInvalid } from "@cell/executor";
import { expect, test } from "bun:test";

import { InspectionGate } from "../src/node-service/inspection-gate.js";

const alive = new AbortController().signal;
const turn = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

/** Starts inspections that run until they are ended by name, and records the order they start in. */
function inspections(gate: InspectionGate): {
  readonly started: string[];
  begin(clientId: string, name: string, signal?: AbortSignal): Promise<string>;
  end(name: string, error?: Error): Promise<void>;
} {
  const started: string[] = [];
  const running = new Map<string, ReturnType<typeof Promise.withResolvers<string>>>();
  return {
    started,
    begin: (clientId, name, signal = alive): Promise<string> => {
      return gate.slotFor(clientId)(signal, () => {
        started.push(name);
        const ending = Promise.withResolvers<string>();
        running.set(name, ending);
        return ending.promise;
      });
    },
    end: async (name, error): Promise<void> => {
      if (error === undefined) running.get(name)?.resolve(name);
      else running.get(name)?.reject(error);
      await turn();
    },
  };
}

// Kills: running more inspections than a client or the node may at once; starting them out of
// order, or keeping another client waiting behind one that is at its own bound.
test("inspections past a bound wait, and start in order as slots are free", async () => {
  const work = inspections(new InspectionGate({ maxInspections: 3, maxInspectionsPerClient: 2 }));
  const all = [
    work.begin("a", "a1"),
    work.begin("a", "a2"),
    work.begin("a", "a3"),
    work.begin("a", "a4"),
    work.begin("b", "b1"),
    work.begin("b", "b2"),
  ];
  await turn();
  expect(work.started).toEqual(["a1", "a2", "b1"]);
  await work.end("b1");
  expect(work.started).toEqual(["a1", "a2", "b1", "b2"]);
  await work.end("a2");
  expect(work.started.at(-1)).toBe("a3");
  await work.end("a1");
  expect(work.started.at(-1)).toBe("a4");
  for (const name of ["a3", "a4", "b2"]) await work.end(name);
  expect(await Promise.all(all)).toEqual(["a1", "a2", "a3", "a4", "b1", "b2"]);
});

// Kills: leaving an inspection waiting after its lease has ended, starting it later, or losing or
// inventing a slot when one leaves the queue.
test("an ended lease leaves the queue at once and takes no slot", async () => {
  const work = inspections(new InspectionGate({ maxInspections: 1 }));
  const ending = new AbortController();
  const first = work.begin("a", "first");
  const second = work.begin("a", "second", ending.signal).catch((error: unknown) => error);
  const third = work.begin("b", "third");
  ending.abort();
  expect(await second).toBeInstanceOf(SyncLeaseInvalid);
  const late = work.begin("a", "late", ending.signal).catch((error: unknown) => error);
  expect(await late).toBeInstanceOf(SyncLeaseInvalid);
  expect(work.started).toEqual(["first"]);
  await work.end("first");
  expect(work.started).toEqual(["first", "third"]);
  const fourth = work.begin("a", "fourth");
  await turn();
  expect(work.started).not.toContain("fourth");
  await work.end("third");
  await work.end("fourth");
  expect(await Promise.all([first, third, fourth])).toEqual(["first", "third", "fourth"]);
});

// Kills: a failed inspection that keeps its slot.
test("a failed inspection frees its slot", async () => {
  const work = inspections(new InspectionGate({ maxInspectionsPerClient: 1 }));
  const failing = work.begin("a", "failing").catch((error: unknown) => error);
  const next = work.begin("a", "next");
  await turn();
  const error = new Error("helper failed");
  await work.end("failing", error);
  expect(await failing).toBe(error);
  await work.end("next");
  expect(await next).toBe("next");
});

// Kills: defaults other than the documented eight for the node and four for a client.
test("by default eight inspections run at once, four of them for one client", async () => {
  const work = inspections(new InspectionGate({}));
  for (const client of ["a", "b", "c"])
    for (let index = 0; index < 5; index += 1) void work.begin(client, client);
  await turn();
  expect(work.started.join("")).toBe("aaaabbbb");
});
