import { expect, test } from "bun:test";

import type { AdmissionPriority } from "../src/admission-catalogue.js";

import { PendingBook } from "../src/admission-pending.js";

type Entry = { priority: AdmissionPriority; client: string };

const always = (): boolean => true;

// Kills: skipping the per-client total decrement on delete, or counting a repeated add twice.
test("PendingBook tracks per-client size across add and delete", () => {
  const book = new PendingBook<Entry>();
  const first: Entry = { client: "a", priority: 1 };
  const second: Entry = { client: "a", priority: 2 };
  book.add(first);
  book.add(first);
  book.add(second);
  expect(book.size).toBe(2);
  expect(book.clientSize("a")).toBe(2);
  expect(book.clientSize("b")).toBe(0);
  book.delete(first);
  book.delete(first);
  expect(book.has(first)).toBe(false);
  expect(book.has(second)).toBe(true);
  expect(book.size).toBe(1);
  expect(book.clientSize("a")).toBe(1);
  book.delete(second);
  expect(book.clientSize("a")).toBe(0);
  expect(book.size).toBe(0);
});

// Kills: deleting an entry that was never added, which would drive another entry's counts down.
test("PendingBook ignores deleting an entry it does not hold", () => {
  const book = new PendingBook<Entry>();
  book.add({ client: "a", priority: 3 });
  book.delete({ client: "a", priority: 3 });
  expect(book.clientSize("a")).toBe(1);
  expect(book.anyAbove(0, always)).toBe(true);
});

// Kills: counting an equal or lower priority as above, or ignoring a deleted client's entries.
test("PendingBook anyAbove counts only live entries strictly above the priority", () => {
  const book = new PendingBook<Entry>();
  const high: Entry = { client: "a", priority: 3 };
  book.add(high);
  book.add({ client: "b", priority: 1 });
  expect(book.anyAbove(2, always)).toBe(true);
  expect(book.anyAbove(3, always)).toBe(false);
  expect(book.anyAbove(1, always)).toBe(true);
  book.delete(high);
  expect(book.anyAbove(1, always)).toBe(false);
  expect(book.anyAbove(0, always)).toBe(true);
});

// Kills: leaving a deleted entry's priority counted while the client still has another entry.
test("PendingBook anyAbove forgets a deleted priority of a client that keeps a lower entry", () => {
  const book = new PendingBook<Entry>();
  const high: Entry = { client: "a", priority: 3 };
  book.add(high);
  book.add({ client: "a", priority: 1 });
  expect(book.anyAbove(1, always)).toBe(true);
  book.delete(high);
  expect(book.clientSize("a")).toBe(1);
  expect(book.anyAbove(1, always)).toBe(false);
  expect(book.anyAbove(0, always)).toBe(true);
});

// Kills: ignoring the eligibility filter, or asking it about a client with nothing above the priority.
test("PendingBook anyAbove consults eligibility only for clients with a higher entry", () => {
  const book = new PendingBook<Entry>();
  book.add({ client: "low", priority: 0 });
  book.add({ client: "high", priority: 3 });
  const asked: string[] = [];
  const result = book.anyAbove(1, (client) => {
    asked.push(client);
    return false;
  });
  expect(result).toBe(false);
  expect(asked).toEqual(["high"]);
});

// Kills: scanning every client after an eligible higher-priority one is found.
test("PendingBook anyAbove stops at the first eligible client", () => {
  const book = new PendingBook<Entry>();
  for (const client of ["a", "b", "c"]) book.add({ client, priority: 3 });
  const asked: string[] = [];
  const result = book.anyAbove(0, (client) => {
    asked.push(client);
    return true;
  });
  expect(result).toBe(true);
  expect(asked).toEqual(["a"]);
});

// Kills: clearing a priority bucket on delete instead of decrementing it, which forgets a sibling entry of the same client and priority.
test("PendingBook keeps counting a second entry of the same client and priority", () => {
  const book = new PendingBook<Entry>();
  const first: Entry = { client: "a", priority: 3 };
  const second: Entry = { client: "a", priority: 3 };
  book.add(first);
  book.add(second);
  book.delete(first);
  expect(book.clientSize("a")).toBe(1);
  expect(book.anyAbove(2, always)).toBe(true);
  book.delete(second);
  expect(book.anyAbove(2, always)).toBe(false);
});
