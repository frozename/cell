import { type NodeConformanceHandle, runNodeConformance } from "@cell/conformance";
import { expect, test } from "bun:test";

import { errorReply, type Fault, type ScriptedNode, scriptedNode } from "./scripted-node.js";

const completions = ["node.rc.exit-zero", "node.rc.exit-nonzero"];
const headers = ["node.precedence.header-unknown-field", "node.precedence.header-verb-mismatch"];
const tokens = [
  "node.precedence.token-tampered.granted-verb",
  "node.precedence.token-tampered.ungranted-verb",
  "node.precedence.token-foreign.granted-verb",
  "node.precedence.token-foreign.ungranted-verb",
];
const released = [
  "node.precedence.lease-released.granted-verb",
  "node.precedence.lease-released.ungranted-verb",
];
const grant = "node.precedence.grant-missing";
const rcErrors = ["node.rc.error-arguments", "node.rc.error-unready"];

async function run({ handle }: ScriptedNode): Promise<string[]> {
  return (await runNodeConformance(() => Promise.resolve(handle))).map(({ check }) => check);
}

function checks(fault: Fault): Promise<string[]> {
  return run(scriptedNode(fault));
}

/** Rewrites the stderr of every completed exec. */
function completedStderr(rewrite: (stderr: string) => string): Fault {
  return ({ verb, outcome }, reply) =>
    verb === "exec" && outcome === "ok" ? { ...reply, stderr: rewrite(reply.stderr) } : reply;
}

// Kills: a suite that flags a conforming node, never sends one of the case requests, or leaks a lease or the node.
test("a conforming node yields no violation and sees every case", async () => {
  const node = scriptedNode();
  expect(await runNodeConformance(() => Promise.resolve(node.handle))).toEqual([]);
  const seen = new Set(
    node.exchanges.map(
      ({ outcome, ungranted, foreign }) =>
        outcome + (ungranted ? " ungranted" : "") + (foreign ? " foreign" : ""),
    ),
  );
  expect([...seen].sort()).toEqual([
    "arguments",
    "grant ungranted",
    "header",
    "ok",
    "released",
    "released ungranted",
    "token",
    "token foreign",
    "token ungranted",
    "token ungranted foreign",
    "unready",
  ]);
  expect(node.state).toEqual({ acquired: 2, released: 2, closed: 1 });
});

// Kills: requiring exactly the five-field trailer, which fails a node whose operator enables phases.
test("the optional phases field is accepted", async () => {
  const phased = completedStderr((stderr) =>
    stderr.replace("@@\n", " request=0.001,admit=0,spawn=0.05,run=0.2,collect=0,finish=0@@\n"),
  );
  expect(await checks(phased)).toEqual([]);
});

// Kills: demanding `unavailable` before the first sync from a node that provides a ready workspace at grant.
test("a node whose workspace is ready at grant is accepted", async () => {
  const ready: Fault = ({ outcome }, reply) =>
    outcome === "unready" ? { rc: 0, stdout: "", stderr: "@@SANDBOX-RC 0 0.1 0 0@@\n" } : reply;
  expect(await checks(ready)).toEqual([]);
});

// Kills: dropping the trailer check, its strict grammar, its final position or its uniqueness.
test("a dropped, corrupt, misplaced or repeated RC trailer names the exec cases", async () => {
  const rewrites: Record<string, (stderr: string) => string> = {
    dropped: () => "",
    "child text only": () => "child\n",
    "missing LF": (stderr) => stderr.trimEnd(),
    CRLF: (stderr) => stderr.replace("\n", "\r\n"),
    overprecise: (stderr) => stderr.replace("0.25", "0.2501"),
    "unknown phase": (stderr) => stderr.replace("@@\n", " queue=0@@\n"),
    "trailing line": (stderr) => stderr + "late\n",
    repeated: (stderr) => stderr + stderr,
    "after an ERR line": (stderr) => errorReply("unavailable").stderr + stderr,
    "after a timeout line": (stderr) => "sandbox-exec: sh timed out after 1s\n" + stderr,
  };
  const results: Record<string, string[]> = {};
  for (const [name, rewrite] of Object.entries(rewrites))
    results[name] = await checks(completedStderr(rewrite));
  expect(results).toEqual(
    Object.fromEntries(Object.keys(rewrites).map((name) => [name, completions])),
  );
});

// Kills: comparing neither the trailer rc with the exchange status nor the status with the child's exit.
test("an rc that differs from the exchange status or the child exit is a violation", async () => {
  expect(await checks(completedStderr((stderr) => stderr.replace("-RC ", "-RC 1")))).toEqual(
    completions,
  );
  const alwaysZero: Fault = ({ verb, outcome }, reply) =>
    verb === "exec" && outcome === "ok"
      ? { ...reply, rc: 0, stderr: "@@SANDBOX-RC 0 0.1 0 0@@\n" }
      : reply;
  expect(await checks(alwaysZero)).toEqual(["node.rc.exit-nonzero"]);
});

// Kills: accepting `reject` for a tampered or foreign token or a released lease.
test("reject where lease_invalid is due names each token and lease case", async () => {
  const fault: Fault = ({ outcome }, reply) =>
    outcome === "token" || outcome === "released" ? errorReply("reject") : reply;
  expect(await checks(fault)).toEqual([...tokens, ...released]);
});

// Kills: probing tokens only with granted verbs, which hides a node that checks the grant first.
test("a node that checks the grant before the token or the lease state is a violation", async () => {
  const fault: Fault = ({ outcome, ungranted }, reply) =>
    ungranted && (outcome === "token" || outcome === "released") ? errorReply("reject") : reply;
  expect(await checks(fault)).toEqual(
    [...tokens, ...released].filter((name) => name.endsWith(".ungranted-verb")),
  );
});

// Kills: treating a successful reply to a foreign client or on a released lease as conforming.
test("serving a foreign client or a released lease is a violation", async () => {
  const served = { rc: 0, stdout: "{}\n", stderr: "" };
  expect(await checks(({ foreign }, reply) => (foreign ? served : reply))).toEqual(
    tokens.filter((name) => name.includes("foreign")),
  );
  expect(await checks(({ outcome }, reply) => (outcome === "released" ? served : reply))).toEqual(
    released,
  );
});

// Kills: accepting `lease_invalid` for a malformed header, so token checks could run first.
test("a node that checks the token before the header is a violation", async () => {
  const fault: Fault = ({ outcome }, reply) =>
    outcome === "header" ? errorReply("lease_invalid") : reply;
  expect(await checks(fault)).toEqual(headers);
});

// Kills: accepting `unavailable`, the next stage's answer, for a verb the lease was never granted.
test("a node that checks the implementation before the grant is a violation", async () => {
  const fault: Fault = ({ outcome }, reply) =>
    outcome === "grant" ? errorReply("unavailable") : reply;
  expect(await checks(fault)).toEqual([grant]);
});

// Kills: accepting stderr after the ERR line, a second result line, a wrong ssh exit or stdout with an error.
test("a malformed error reply names every error case", async () => {
  const trailer = "@@SANDBOX-RC 65 0 0 0@@\n";
  const faults: Record<string, (reply: ReturnType<typeof errorReply>) => typeof reply> = {
    "stderr after ERR": (reply) => ({ ...reply, stderr: reply.stderr + "late\n" }),
    "bytes after ERR": (reply) => ({ ...reply, stderr: reply.stderr + "late" }),
    "repeated ERR": (reply) => ({ ...reply, stderr: reply.stderr + reply.stderr }),
    "trailer before ERR": (reply) => ({ ...reply, stderr: trailer + reply.stderr }),
    "trailer after ERR": (reply) => ({ ...reply, stderr: reply.stderr + trailer }),
    "wrong exit": (reply) => ({ ...reply, rc: reply.rc === 65 ? 69 : 65 }),
    "zero exit": (reply) => ({ ...reply, rc: 0 }),
    stdout: (reply) => ({ ...reply, stdout: "{}\n" }),
  };
  const every = [...rcErrors, ...headers, ...tokens, grant, ...released];
  const results: Record<string, string[]> = {};
  for (const [name, change] of Object.entries(faults))
    results[name] = await checks(({ outcome }, reply) =>
      outcome === "ok" ? reply : change(reply),
    );
  expect(results).toEqual(Object.fromEntries(Object.keys(faults).map((name) => [name, every])));
});

// Kills: reporting a violation without saying what was expected and what the node answered.
test("a violation states the expected and the received result", async () => {
  const { handle } = scriptedNode(({ outcome }, reply) =>
    outcome === "grant" ? errorReply("unavailable") : reply,
  );
  expect(await runNodeConformance(() => Promise.resolve(handle))).toEqual([
    { check: grant, detail: "expected a reject error, received a valid unavailable error" },
  ]);
});

// Kills: letting one failing call abort the suite, skipping the release or the close after it, or passing a group whose lease was refused.
test("control and exchange failures become violations and the node is still closed", async () => {
  const variants: Record<
    string,
    (handle: NodeConformanceHandle) => Partial<NodeConformanceHandle>
  > = {
    refused: ({ control }) => ({
      control: {
        ...control,
        acquire: () => Promise.resolve({ ok: false, reason: "Draining", detail: "Draining" }),
      },
    }),
    "failed acquire": ({ control }) => ({
      control: { ...control, acquire: () => Promise.reject(new Error("offline")) },
    }),
    "failed release": ({ control }) => ({
      control: { ...control, release: () => Promise.reject(new Error("offline")) },
    }),
    "failed exchange": () => ({ foreignExchange: () => Promise.reject(new Error("offline")) }),
  };
  const results: Record<string, string[]> = {};
  const closed: number[] = [];
  const leaked: number[] = [];
  for (const [name, variant] of Object.entries(variants)) {
    const node = scriptedNode();
    const handle = { ...node.handle, ...variant(node.handle) };
    results[name] = await run({ ...node, handle });
    closed.push(node.state.closed);
    if (name === "failed exchange") leaked.push(node.state.acquired - node.state.released);
  }
  expect(results).toEqual({
    refused: ["node.rc.acquire", "node.precedence.acquire"],
    "failed acquire": ["node.rc.acquire", "node.precedence.acquire"],
    "failed release": ["node.rc.release", "node.precedence.release"],
    "failed exchange": tokens.filter((name) => name.includes("foreign")),
  });
  expect(closed).toEqual([1, 1, 1, 1]);
  expect(leaked).toEqual([0]);
});
