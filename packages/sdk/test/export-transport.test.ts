import {
  type DataPlaneVerb,
  encodeDataPlaneError,
  encodeRcTrailer,
  type ExecRequest,
  EXPORT_MAX_BYTES,
  type ExportPlanRequest,
  type ExportPlanResponse,
  type ExportReadRequest,
} from "@cell/contract";
import {
  type ClientGrant,
  createExchangeConnect,
  type DataExchangeReply,
  exportVerbsAvailable,
} from "@cell/sdk";
import { expect, test } from "bun:test";

import { replyCap } from "../src/client-data.js";
import { maxLineBytes } from "../src/client-stream.js";
import { execToken, exportTar, grant, hello, verbs } from "./client-fixtures.js";

const exportVerbs: readonly DataPlaneVerb[] = [...verbs, "export-plan", "export-read"];

function exportGrant(granted: readonly DataPlaneVerb[] = exportVerbs): ClientGrant {
  return { ...grant(), execToken: execToken(0, 900, "check", granted) };
}

const token = exportGrant().execToken;
const planRequest: ExportPlanRequest = { verb: "export-plan", execToken: token, args: {} };
const selection = [".cell-export/a.txt", ".cell-export/b.txt"];
const readRequest: ExportReadRequest = {
  verb: "export-read",
  execToken: token,
  args: { paths: selection },
};
const exported = await exportTar(
  selection.map((path) => ({ path, data: new TextEncoder().encode(path) })),
);
const { body, plan } = exported;
const digest = exported.line.sha256;
const execRequest: ExecRequest = {
  verb: "exec",
  execToken: token,
  args: {
    argv: ["bun", "test"],
    cwd: ".",
    env: {},
    stdin: null,
    timeoutS: 2,
    execId: "exec",
    outputMaxBytes: 1000,
  },
};

function text(stdout: string | Uint8Array = "", stderr = "", rc = 0): DataExchangeReply {
  const encode = (value: string | Uint8Array): Uint8Array =>
    typeof value === "string" ? new TextEncoder().encode(value) : value;
  return { rc, stdout: encode(stdout), stderr: encode(stderr) };
}

function framed(line: object, payload: Uint8Array = body): DataExchangeReply {
  return text(Buffer.concat([Buffer.from(JSON.stringify(line) + "\n"), payload]));
}

const execDone = text("", encodeRcTrailer({ rc: 0, secs: 0.01, cpuS: 0, peakRssKiB: 128 }));

async function connected(
  answers: readonly DataExchangeReply[],
  lease: ClientGrant = exportGrant(),
): Promise<{
  data: Awaited<ReturnType<ReturnType<typeof createExchangeConnect>>>;
  calls: { verb: DataPlaneVerb; stdin: string }[];
}> {
  const queue = answers.values();
  const calls: { verb: DataPlaneVerb; stdin: string }[] = [];
  const data = await createExchangeConnect(async (verb, stdin) => {
    calls.push({ verb, stdin: await new Response(stdin).text() });
    return queue.next().value ?? text();
  })(lease);
  return { data, calls };
}

async function planned(
  answers: readonly DataExchangeReply[] = [],
  reported: ExportPlanResponse = plan,
): Promise<Awaited<ReturnType<typeof connected>>> {
  const session = await connected([
    text(hello(exportVerbs)),
    framed(reported, new Uint8Array()),
    ...answers,
  ]);
  await session.data.hello({ verb: "hello", execToken: token, args: {} });
  expect(await session.data.exportPlan(planRequest)).toEqual(reported);
  return session;
}

const captureError = (error: unknown): unknown => error;

// Kills: treating export as available when only one side names both verbs, or when one verb is missing.
test.each([
  { advertised: exportVerbs, granted: exportVerbs, available: true },
  { advertised: verbs, granted: exportVerbs, available: false },
  { advertised: exportVerbs, granted: verbs, available: false },
  { advertised: [...verbs, "export-plan"], granted: exportVerbs, available: false },
  { advertised: exportVerbs, granted: [...verbs, "export-read"], available: false },
] as const)("export availability %#", ({ advertised, granted, available }) => {
  expect(exportVerbsAvailable(advertised, granted)).toBe(available);
});

// Kills: dispatching export-plan under another verb, rewriting its header, or returning an unparsed reply.
test("sends one exact export-plan header and returns the checked plan", async () => {
  const { calls } = await planned();
  expect(calls.map(({ verb }) => verb)).toEqual(["hello", "export-plan"]);
  expect(calls[1]?.stdin).toBe(JSON.stringify(planRequest) + "\n");
});

// Kills: sending an export verb before the session has a hello that advertises it.
test("refuses export-plan before hello without sending it", async () => {
  const { data, calls } = await connected([]);
  expect(await data.exportPlan(planRequest).catch(captureError)).toMatchObject({
    reason: "client_error",
  });
  expect(calls).toEqual([]);
});

// Kills: sending an export verb after a hello that omits it, on a hello of another contract, or for claims that do not carry it.
test.each([
  { name: "not advertised", hello: hello(), lease: exportGrant() },
  { name: "not granted", hello: hello(exportVerbs), lease: exportGrant(verbs) },
  {
    name: "minor level",
    hello: hello(exportVerbs).replace('"contract":"v1"', '"contract":"v1.1"'),
    lease: exportGrant(),
  },
  {
    name: "other contract",
    hello: hello(exportVerbs).replace('"contract":"v1"', '"contract":"v2"'),
    lease: exportGrant(),
  },
])("refuses export-plan without sending it: $name", async ({ hello: line, lease }) => {
  const { data, calls } = await connected([text(line)], lease);
  await data.hello({ verb: "hello", execToken: lease.execToken, args: {} });
  const request = { ...planRequest, execToken: lease.execToken };
  expect(await data.exportPlan(request).catch(captureError)).toMatchObject({
    reason: "client_error",
  });
  expect(calls.map(({ verb }) => verb)).toEqual(["hello"]);
});

// Kills: sending an export request the contract schema refuses, here a selection out of byte order.
test("refuses a malformed export request without sending it", async () => {
  const { data, calls } = await planned();
  const request = { ...readRequest, args: { paths: selection.toReversed() } };
  expect(await data.exportRead(request).catch(captureError)).toMatchObject({
    reason: "client_error",
  });
  expect(calls.map(({ verb }) => verb)).toEqual(["hello", "export-plan"]);
});

// Kills: accepting a plan whose totals disagree with its files.
test("reports a plan with inconsistent totals as a transport failure", async () => {
  const { data } = await connected([
    text(hello(exportVerbs)),
    framed({ ...plan, totalBytes: 3 }, new Uint8Array()),
  ]);
  await data.hello({ verb: "hello", execToken: token, args: {} });
  expect(await data.exportPlan(planRequest).catch(captureError)).toMatchObject({
    reason: "transport",
  });
});

// Kills: hiding the node's export refusal code behind its shared defer reason.
test.each([
  { code: "reject", ...encodeDataPlaneError({ code: "reject", sshExit: 65, message: "No" }) },
  { code: "quota", ...encodeDataPlaneError({ code: "quota", sshExit: 65, message: "Full" }) },
  {
    code: "unavailable",
    ...encodeDataPlaneError({ code: "unavailable", sshExit: 69, message: "Busy" }),
  },
])("an export-plan refusal keeps the code $code", async ({ code, line, sshExit }) => {
  const { data } = await connected([text(hello(exportVerbs)), text("", line, sshExit)]);
  await data.hello({ verb: "hello", execToken: token, args: {} });
  expect(await data.exportPlan(planRequest).catch(captureError)).toMatchObject({
    reason: "client_error",
    refusal: code,
  });
});

// Kills: dropping the reply line, returning a body the line does not describe, dropping its checked members, or rewriting the export-read header.
test("returns the export-read body the reply line describes", async () => {
  const { data, calls } = await planned([framed(exported.line)]);
  expect(await data.exportRead(readRequest)).toEqual({
    ...exported.line,
    body,
    members: plan.files,
  });
  expect(calls.at(-1)).toEqual({
    verb: "export-read",
    stdin: JSON.stringify(readRequest) + "\n",
  });
});

// Kills: accepting a truncated body, an extra byte, a digest the body does not have, or node output on stderr.
test.each([
  { name: "short body", reply: framed({ bytes: body.length + 1, sha256: digest }) },
  { name: "extra byte", reply: framed({ bytes: body.length - 1, sha256: digest }) },
  { name: "digest mismatch", reply: framed({ bytes: body.length, sha256: "b".repeat(64) }) },
  { name: "no reply line", reply: text(body) },
  { name: "stderr", reply: { ...framed(exported.line), stderr: Uint8Array.of(10) } },
])("reports an export-read reply with $name as a transport failure", async ({ reply }) => {
  const { data } = await planned([reply]);
  expect(await data.exportRead(readRequest).catch(captureError)).toMatchObject({
    reason: "transport",
  });
});

// Kills: selecting a path the last plan did not report.
test("refuses an export-read of an unplanned path without sending it", async () => {
  const { data, calls } = await planned();
  const request = { ...readRequest, args: { paths: [".cell-export/c.txt"] } };
  expect(await data.exportRead(request).catch(captureError)).toMatchObject({
    reason: "client_error",
  });
  expect(calls.map(({ verb }) => verb)).toEqual(["hello", "export-plan"]);
});

// Kills: checking only that some selected path is planned, so a mixed selection reaches the node.
test("refuses an export-read that mixes planned and unplanned paths without sending it", async () => {
  const { data, calls } = await planned();
  const request = { ...readRequest, args: { paths: [".cell-export/a.txt", ".cell-export/c.txt"] } };
  expect(await data.exportRead(request).catch(captureError)).toMatchObject({
    reason: "client_error",
  });
  expect(calls.map(({ verb }) => verb)).toEqual(["hello", "export-plan"]);
});

// Kills: keeping the verbs of the first hello after a later hello that drops them.
test("refuses export-plan after a later hello drops the export verbs", async () => {
  const { data, calls } = await connected([text(hello(exportVerbs)), text(hello())]);
  await data.hello({ verb: "hello", execToken: token, args: {} });
  await data.hello({ verb: "hello", execToken: token, args: {} });
  expect(await data.exportPlan(planRequest).catch(captureError)).toMatchObject({
    reason: "client_error",
  });
  expect(calls.map(({ verb }) => verb)).toEqual(["hello", "hello"]);
});

// Kills: keeping the verbs of an earlier hello once a later hello fails.
test("refuses export-plan after a later hello fails", async () => {
  const { data, calls } = await connected([text(hello(exportVerbs)), text("", "", 255)]);
  await data.hello({ verb: "hello", execToken: token, args: {} });
  expect(
    await data.hello({ verb: "hello", execToken: token, args: {} }).catch(captureError),
  ).toMatchObject({ reason: "ssh" });
  expect(await data.exportPlan(planRequest).catch(captureError)).toMatchObject({
    reason: "client_error",
  });
  expect(calls.map(({ verb }) => verb)).toEqual(["hello", "hello"]);
});

// Kills: bounding an in-process export-read body by the structured line cap.
test("accepts an in-process export-read body longer than the line cap", async () => {
  const large = await exportTar(
    selection.map((path) => ({ path, data: new Uint8Array(maxLineBytes / 2 + 1).fill(7) })),
  );
  const { data } = await planned([framed(large.line, large.body)], large.plan);
  const result = await data.exportRead(readRequest);
  expect({ bytes: result.bytes, sha256: result.sha256, members: result.members }).toEqual({
    ...large.line,
    members: large.plan.files,
  });
  expect(result.bytes).toBeGreaterThan(maxLineBytes + 1);
});

// Kills: returning a body whose digest matches its line but whose members differ from the plan.
test("reports an export-read body whose members differ from the plan as a transport failure", async () => {
  const other = await exportTar(selection.map((path) => ({ path, data: Uint8Array.of(1) })));
  const { data } = await planned([framed(other.line, other.body)]);
  expect(await data.exportRead(readRequest).catch(captureError)).toMatchObject({
    reason: "transport",
  });
});

// Kills: reporting an export-read over the tar cap as anything but a DEFER client_error, or dropping its quota code.
test("an export-read quota refusal defers as client_error and keeps the code", async () => {
  const { line, sshExit } = encodeDataPlaneError({ code: "quota", sshExit: 65, message: "Full" });
  const { data } = await planned([text("", line, sshExit)]);
  expect(await data.exportRead(readRequest).catch(captureError)).toMatchObject({
    reason: "client_error",
    refusal: "quota",
  });
});

// Kills: bounding in-process export-read stderr by the export cap instead of the line cap.
test("refuses in-process export-read stderr longer than the line cap by its length alone", async () => {
  // A stderr the client can measure but not decode: any decode past the cap check throws a TypeError.
  const stderr = new Proxy(new Uint8Array(maxLineBytes + 2), {
    get: (target, key): unknown => Reflect.get(target, key),
  });
  const { data } = await planned([{ ...framed(exported.line), stderr }]);
  expect(await data.exportRead(readRequest).catch(captureError)).toMatchObject({
    reason: "transport",
  });
});

// Kills: reading after an exec invalidated the plan.
test("refuses an export-read after an exec without sending it", async () => {
  const { data, calls } = await planned([execDone]);
  await data.exec(execRequest);
  expect(await data.exportRead(readRequest).catch(captureError)).toMatchObject({
    reason: "client_error",
  });
  expect(calls.map(({ verb }) => verb)).toEqual(["hello", "export-plan", "exec"]);
});

// Kills: recording a plan whose reply arrives after an exec that started while it was in flight.
test("refuses an export-read of a plan an overlapping exec invalidated", async () => {
  const held = Promise.withResolvers<DataExchangeReply>();
  const answers = [text(hello(exportVerbs)), held.promise, execDone].values();
  const data = await createExchangeConnect(async (_verb, stdin) => {
    await new Response(stdin).arrayBuffer();
    return (await answers.next().value) ?? text();
  })(exportGrant());
  await data.hello({ verb: "hello", execToken: token, args: {} });
  const pending = data.exportPlan(planRequest);
  await data.exec(execRequest);
  held.resolve(framed(plan, new Uint8Array()));
  expect(await pending).toEqual(plan);
  expect(await data.exportRead(readRequest).catch(captureError)).toMatchObject({
    reason: "client_error",
  });
});

// Kills: keeping an earlier plan once a later export-plan fails.
test("refuses an export-read after a failed re-plan without sending it", async () => {
  const refusal = encodeDataPlaneError({ code: "reject", sshExit: 65, message: "No" });
  const { data, calls } = await planned([text("", refusal.line, refusal.sshExit)]);
  expect(await data.exportPlan(planRequest).catch(captureError)).toMatchObject({
    refusal: "reject",
  });
  expect(await data.exportRead(readRequest).catch(captureError)).toMatchObject({
    reason: "client_error",
  });
  expect(calls.map(({ verb }) => verb)).toEqual(["hello", "export-plan", "export-plan"]);
});

// Kills: reading without a plan because the node would refuse it anyway.
test("refuses export-read before any plan without sending it", async () => {
  const { data, calls } = await connected([text(hello(exportVerbs))]);
  await data.hello({ verb: "hello", execToken: token, args: {} });
  expect(await data.exportRead(readRequest).catch(captureError)).toMatchObject({
    reason: "client_error",
  });
  expect(calls).toHaveLength(1);
});

// Kills: bounding an export-read body by the structured line cap, or widening the stderr cap with it.
test("bounds export-read stdout by the export cap and its stderr by the line cap", () => {
  expect(replyCap("export-read")).toEqual({
    stdout: maxLineBytes + 1 + EXPORT_MAX_BYTES,
    stderr: maxLineBytes + 1,
  });
  expect(replyCap("export-plan")).toEqual({ stdout: maxLineBytes + 1, stderr: maxLineBytes + 1 });
  expect(replyCap("exec", { outputMaxBytes: 10 })).toEqual({ stdout: 65556, stderr: 65556 });
});
