import { EXPORT_MAX_BYTES, type ExportPlanFile } from "@cell/contract";
import { KeyedMap } from "@cell/contract/untrusted";
import { expect, test } from "bun:test";

import { maxLineBytes } from "../src/client-stream.js";
import { exportMembers, readExportReply } from "../src/export-reply.js";
import { exportTar } from "./client-fixtures.js";

const encoder = new TextEncoder();
const captureError = (error: unknown): unknown => error;
const digest = "a".repeat(64);
const files = [
  { path: ".cell-export/a.txt", data: encoder.encode("alpha") },
  { path: ".cell-export/b.txt", data: new Uint8Array() },
];
const selection = files.map(({ path }) => path);

function line(bytes: number): Uint8Array {
  return encoder.encode(JSON.stringify({ bytes, sha256: digest }) + "\n");
}

async function* chunks(...parts: Uint8Array[]): AsyncGenerator<Uint8Array> {
  for (const part of parts) yield await Promise.resolve(part);
}

/** A reply that never ends: each pull counts, so a test sees whether the reader stopped. */
function endless(first: Uint8Array): { source: AsyncIterable<Uint8Array>; pulls: () => number } {
  let pulls = 0;
  async function* source(): AsyncGenerator<Uint8Array> {
    yield first;
    for (;;) {
      pulls++;
      yield await Promise.resolve(new Uint8Array(4096));
    }
  }
  return { source: source(), pulls: () => pulls };
}

function planOf(planned: readonly ExportPlanFile[]): KeyedMap<string, ExportPlanFile> {
  return new KeyedMap(planned.map((file) => [file.path, file] as const));
}

// Kills: cutting the line at a chunk boundary instead of at its LF, or dropping body bytes that arrive with the line.
test("splits the reply line from the body across any chunking", async () => {
  const head = line(5);
  const reply = await readExportReply(
    chunks(head.subarray(0, 3), head.subarray(3), Uint8Array.of(1, 2), Uint8Array.of(3, 4, 5)),
  );
  expect(reply).toEqual({ stdout: head, body: Uint8Array.of(1, 2, 3, 4, 5) });
  const together = await readExportReply(chunks(Uint8Array.from([...line(2), 8, 9])));
  expect(together).toEqual({ stdout: line(2), body: Uint8Array.of(8, 9) });
});

// Kills: treating a reply without a line as a body, which hides the node's refusal on stderr.
test("returns a reply without a line as it is, with no body", async () => {
  const reply = await readExportReply(chunks(encoder.encode("no line")));
  expect(reply).toEqual({ stdout: encoder.encode("no line"), body: new Uint8Array() });
});

// Kills: accepting a body shorter than the line says.
test("refuses a truncated body as a transport failure", async () => {
  expect(
    await readExportReply(chunks(line(5), Uint8Array.of(1, 2, 3, 4))).catch(captureError),
  ).toMatchObject({ reason: "transport" });
});

// Kills: accepting bytes after the body, or reading them to the end before refusing.
test("refuses a byte past the body without reading the rest", async () => {
  const { source, pulls } = endless(Uint8Array.from([...line(2), 1, 2, 3]));
  expect(await readExportReply(source).catch(captureError)).toMatchObject({
    reason: "transport",
  });
  expect(pulls()).toBe(0);
});

// Kills: bounding the body by anything but the export cap, off by one either way.
test("accepts a body exactly at the cap and refuses a line one byte over it", async () => {
  const cap = 4096;
  const body = new Uint8Array(cap).fill(1);
  expect((await readExportReply(chunks(line(cap), body), cap)).body).toEqual(body);
  const { source, pulls } = endless(line(cap + 1));
  expect(await readExportReply(source, cap).catch(captureError)).toMatchObject({
    reason: "transport",
  });
  expect(pulls()).toBe(0);
});

// Kills: dropping the contract schema's own cap on the reply line's byte count.
test("refuses a line naming more than the export cap", async () => {
  expect(
    await readExportReply(chunks(line(EXPORT_MAX_BYTES + 1))).catch(captureError),
  ).toMatchObject({ reason: "transport" });
});

// Kills: holding an unbounded reply line while waiting for its LF.
test("refuses a reply line longer than the line cap without reading on", async () => {
  const { source, pulls } = endless(new Uint8Array(maxLineBytes + 2).fill(0x20));
  expect(await readExportReply(source).catch(captureError)).toMatchObject({
    reason: "transport",
  });
  expect(pulls()).toBe(0);
});

// Kills: sizing the body from a line that is not an export-read reply.
test("refuses a reply line that is not an export-read reply", async () => {
  const bad = encoder.encode(JSON.stringify({ bytes: 1 }) + "\n");
  expect(await readExportReply(chunks(bad, Uint8Array.of(1))).catch(captureError)).toMatchObject({
    reason: "transport",
  });
});

// Kills: returning members the plan does not describe, or dropping the members of a valid body.
test("returns the members of a body that matches the plan", async () => {
  const { body, plan } = await exportTar(files);
  expect(await exportMembers(body, selection, planOf(plan.files))).toEqual(plan.files);
});

// Kills: accepting a body that is not an export tar once its digest matched the line.
test("refuses a body that is not an export tar", async () => {
  const { plan } = await exportTar(files);
  expect(
    await exportMembers(new Uint8Array(1024), selection, planOf(plan.files)).catch(captureError),
  ).toMatchObject({ reason: "transport" });
});

// Kills: trusting the node to confine member paths, when the reader accepts any safe path.
test("refuses a member outside the plan", async () => {
  const { plan } = await exportTar(files);
  const { body } = await exportTar([...files, { path: "src/index.ts", data: Uint8Array.of(1) }]);
  expect(
    await exportMembers(body, selection, planOf(plan.files)).catch(captureError),
  ).toMatchObject({ reason: "transport" });
});

// Kills: accepting a member whose bytes differ from the planned digest.
test("refuses a member whose digest differs from the plan", async () => {
  const { body, plan } = await exportTar(files);
  const planned = plan.files.map((file, index) =>
    index === 0 ? { ...file, sha256: digest } : file,
  );
  expect(await exportMembers(body, selection, planOf(planned)).catch(captureError)).toMatchObject({
    reason: "transport",
  });
});

// Kills: comparing digests but not sizes with the plan.
test("refuses a member whose size differs from the plan", async () => {
  const { body, plan } = await exportTar(files);
  const planned = plan.files.map((file, index) => (index === 0 ? { ...file, size: 4 } : file));
  expect(await exportMembers(body, selection, planOf(planned)).catch(captureError)).toMatchObject({
    reason: "transport",
  });
});

// Kills: accepting a body that omits a selected file, or holds a planned file that was not selected.
test("refuses members that are not exactly the selection", async () => {
  const { plan } = await exportTar(files);
  const first = files.slice(0, 1);
  const { body } = await exportTar(first);
  expect(
    await exportMembers(body, selection, planOf(plan.files)).catch(captureError),
  ).toMatchObject({ reason: "transport" });
  const full = await exportTar(files);
  expect(
    await exportMembers(
      full.body,
      first.map(({ path }) => path),
      planOf(plan.files),
    ).catch(captureError),
  ).toMatchObject({ reason: "transport" });
});

// Kills: returning a planned member in place of the selected one.
test("refuses a planned member that stands in for the selected one", async () => {
  const { plan } = await exportTar(files);
  const { body } = await exportTar(files.slice(1));
  expect(
    await exportMembers(body, selection.slice(0, 1), planOf(plan.files)).catch(captureError),
  ).toMatchObject({ reason: "transport" });
});
