import { type DeferReason, NodeSandboxRefusalSchema } from "@cell/contract";
import {
  type DownMark,
  type PlacementAttempt,
  type PlacementCandidate,
  type PlacementFailure,
  type PlacementProfile,
  type PlacementReport,
  runWithCandidates,
} from "@cell/sdk";
import { expect, test } from "bun:test";

const NOW = 1_000_000;
const LATER = NOW + 5_000;
const DOWN_MS = 60_000;

const open = { enabled: true, draining: false, kinds: ["check"] } as const;
const disabled = { ...open, enabled: false };
const draining = { ...open, draining: true };
const otherKind = { ...open, kinds: ["build"] } as const;

type Offers = Readonly<Record<string, PlacementCandidate["offer"]>>;
type Attempts = Readonly<Record<string, PlacementAttempt<string>>>;
type Marks = Readonly<Record<string, DownMark>>;
type Setup = {
  readonly offers: Offers;
  readonly attempts?: Attempts;
  readonly marks?: Marks;
  readonly placement?: PlacementProfile;
};
type Run = { readonly calls: readonly string[]; readonly report: PlacementReport<string> };

const ok = { kind: "result", result: "ran" } as const;

function before(failure: PlacementFailure): PlacementAttempt<string> {
  return { kind: "failure", failure, execMayHaveBegun: false, observedAtMs: LATER };
}

function after(failure: PlacementFailure): PlacementAttempt<string> {
  return { kind: "failure", failure, execMayHaveBegun: true, observedAtMs: LATER };
}

function mark(reason: DownMark["reason"], observedAtMs = NOW): DownMark {
  return { reason, observedAtMs };
}

function listed(...nodes: readonly string[]): PlacementCandidate[] {
  return nodes.map((node) => ({ node, offer: open }));
}

async function run(
  candidates: readonly PlacementCandidate[],
  setup: Omit<Setup, "offers">,
): Promise<Run> {
  const calls: string[] = [];
  const report = await runWithCandidates({
    candidates,
    kind: "check",
    placement: setup.placement ?? {},
    nowMs: NOW,
    downMarks: new Map(Object.entries(setup.marks ?? {})),
    attempt: ({ node }) => {
      calls.push(node);
      const scripted = setup.attempts?.[node];
      return scripted === undefined
        ? Promise.reject(new Error(`unexpected attempt on ${node}`))
        : Promise.resolve(scripted);
    },
  });
  return { calls, report };
}

type Row = Setup & {
  readonly rule: string;
  readonly calls: readonly string[];
  readonly attempted: readonly string[];
  readonly outcome: PlacementReport<string>["outcome"];
  readonly drifted?: readonly string[];
  readonly down?: Marks;
};

function ran(node: string): Row["outcome"] {
  return { kind: "result", node, result: "ran" };
}

function defer(reason: DeferReason, node: string): Row["outcome"] {
  return { kind: "defer", reason, node };
}

const rows: readonly Row[] = [
  {
    rule: "candidates keep the offer order",
    offers: { zulu: open, alpha: open, mike: open },
    attempts: { zulu: before("LoadHigh"), alpha: before("SwapHigh"), mike: ok },
    calls: ["zulu", "alpha", "mike"],
    attempted: ["zulu", "alpha", "mike"],
    outcome: ran("mike"),
  },
  {
    rule: "a down node is skipped without an attempt",
    offers: { a: open, b: open },
    marks: { a: mark("ssh", NOW - DOWN_MS + 1) },
    attempts: { b: ok },
    calls: ["b"],
    attempted: ["b"],
    outcome: ran("b"),
    down: { a: mark("ssh", NOW - DOWN_MS + 1) },
  },
  {
    rule: "a mark ends 60 s after observation",
    offers: { a: open },
    marks: { a: mark("ssh", NOW - DOWN_MS) },
    attempts: { a: ok },
    calls: ["a"],
    attempted: ["a"],
    outcome: ran("a"),
    down: { a: mark("ssh", NOW - DOWN_MS) },
  },
  {
    rule: "a mark that ends during an earlier attempt no longer skips",
    offers: { a: open, b: open },
    marks: { b: mark("ssh", LATER - DOWN_MS) },
    attempts: { a: before("LoadHigh"), b: ok },
    calls: ["a", "b"],
    attempted: ["a", "b"],
    outcome: ran("b"),
    down: { b: mark("ssh", LATER - DOWN_MS) },
  },
  {
    rule: "a disabled node is one SandboxDisabled attempt ahead of its other flags",
    offers: { a: { enabled: false, draining: true, kinds: [] } },
    calls: [],
    attempted: ["a"],
    outcome: defer("SandboxDisabled", "a"),
  },
  {
    rule: "a draining node is one Draining attempt ahead of a missing kind",
    offers: { a: { enabled: true, draining: true, kinds: [] } },
    calls: [],
    attempted: ["a"],
    outcome: defer("Draining", "a"),
  },
  {
    rule: "a missing kind is one KindNotOffered attempt",
    offers: { a: otherKind },
    calls: [],
    attempted: ["a"],
    outcome: defer("KindNotOffered", "a"),
  },
  {
    rule: "refused offers move on",
    offers: { a: disabled, b: draining, c: otherKind, d: open },
    attempts: { d: ok },
    calls: ["d"],
    attempted: ["a", "b", "c", "d"],
    outcome: ran("d"),
  },
  {
    rule: "an offer version mismatch is an attempt, skips the node and signals drift",
    offers: { a: "ContractMismatch", b: open },
    attempts: { b: ok },
    calls: ["b"],
    attempted: ["a", "b"],
    outcome: ran("b"),
    drifted: ["a"],
  },
  {
    rule: "a version mismatch during an attempt signals drift",
    offers: { a: open },
    attempts: { a: before("ContractMismatch") },
    calls: ["a"],
    attempted: ["a"],
    outcome: defer("ContractMismatch", "a"),
    drifted: ["a"],
  },
  {
    rule: "ssh and transport mark their node down from observation",
    offers: { a: open, b: open, c: open },
    attempts: { a: before("ssh"), b: before("transport"), c: before("preempted") },
    calls: ["a", "b", "c"],
    attempted: ["a", "b", "c"],
    outcome: defer("preempted", "c"),
    down: { a: mark("ssh", LATER), b: mark("transport", LATER) },
  },
  {
    rule: "exhaustion reports the last attempted node even when a later one was skipped",
    offers: { a: open, b: disabled, c: open },
    marks: { c: mark("ssh") },
    attempts: { a: before("LoadHigh") },
    calls: ["a"],
    attempted: ["a", "b"],
    outcome: defer("SandboxDisabled", "b"),
    down: { c: mark("ssh") },
  },
  {
    rule: "all candidates down reports the most recent mark among them",
    offers: { a: open, b: open, c: open },
    marks: {
      a: mark("ssh", NOW - 30),
      b: mark("transport", NOW - 10),
      c: mark("ssh", NOW - 20),
      elsewhere: mark("ssh", NOW),
    },
    calls: [],
    attempted: [],
    outcome: defer("transport", "b"),
    down: {
      a: mark("ssh", NOW - 30),
      b: mark("transport", NOW - 10),
      c: mark("ssh", NOW - 20),
      elsewhere: mark("ssh", NOW),
    },
  },
  {
    rule: "no candidates is KindNotOffered",
    offers: {},
    calls: [],
    attempted: [],
    outcome: { kind: "defer", reason: "KindNotOffered" },
  },
  {
    rule: "a retry goes to the next candidate that accepts it under the pre-exec rules",
    offers: { a: open, b: disabled, c: open, d: open, e: open },
    marks: { c: mark("ssh") },
    placement: { retryAfterExec: true },
    attempts: { a: after("preempted"), d: before("LoadHigh"), e: ok },
    calls: ["a", "d", "e"],
    attempted: ["a", "b", "d", "e"],
    outcome: ran("e"),
    down: { c: mark("ssh") },
  },
  {
    rule: "a retry no candidate accepts reports the original reason",
    offers: { a: open, b: draining, c: open },
    placement: { retryAfterExec: true },
    attempts: { a: after("preempted"), c: before("ssh") },
    calls: ["a", "c"],
    attempted: ["a", "b", "c"],
    outcome: defer("preempted", "a"),
    down: { c: mark("ssh", LATER) },
  },
  {
    rule: "a terminal failure before the retry executes reports the original reason",
    offers: { a: open, b: open, c: open },
    placement: { retryAfterExec: true },
    attempts: { a: after("transport"), b: before("client_error"), c: ok },
    calls: ["a", "b"],
    attempted: ["a", "b"],
    outcome: defer("transport", "a"),
    down: { a: mark("transport", LATER) },
  },
  {
    rule: "the failure of a retry that executed is final",
    offers: { a: open, b: open, c: open },
    placement: { retryAfterExec: true },
    attempts: { a: after("preempted"), b: after("client_error"), c: ok },
    calls: ["a", "b"],
    attempted: ["a", "b"],
    outcome: defer("client_error", "b"),
  },
];

// Kills: any single rule of placement profile v1 changed: order, skip, flag precedence, attempt accounting, mark expiry, exhaustion reason or retry eligibility.
test.each(rows)("placement profile: $rule", async (row) => {
  const candidates = Object.entries(row.offers).map(([node, offer]) => ({ node, offer }));
  const { calls, report } = await run(candidates, row);
  expect(calls).toEqual([...row.calls]);
  expect(report).toEqual({
    outcome: row.outcome,
    attempted: row.attempted,
    drifted: row.drifted ?? [],
    downMarks: new Map(Object.entries(row.down ?? {})),
  });
});

const advancing: readonly (readonly [PlacementFailure, DeferReason])[] = [
  ...NodeSandboxRefusalSchema.options.map((reason) => [reason, reason] as const),
  ["ContractMismatch", "ContractMismatch"],
  ["ssh", "ssh"],
  ["transport", "transport"],
  ["preempted", "preempted"],
  ["unauthorized", "client_error"],
  ["unavailable", "client_error"],
];

// Kills: making a pre-exec refusal terminal, requiring retryAfterExec for it, or emitting a cause outside the DEFER vocabulary.
test.each(advancing)("a pre-exec %s moves on and reports %s when last", async (failure, reason) => {
  const moved = await run(listed("a", "b"), { attempts: { a: before(failure), b: ok } });
  expect(moved.calls).toEqual(["a", "b"]);
  expect(moved.report.outcome).toEqual(ran("b"));
  const last = await run(listed("a"), { attempts: { a: before(failure) } });
  expect(last.report.outcome).toEqual(defer(reason, "a"));
});

const terminal = ["client_error", "disabled", "repo_not_allowed", "toolchain_unsupported"] as const;

// Kills: treating a failure the profile does not list as retryable.
test.each(terminal)("a pre-exec %s is terminal", async (failure) => {
  const { calls, report } = await run(listed("a", "b"), {
    attempts: { a: before(failure), b: ok },
  });
  expect(calls).toEqual(["a"]);
  expect(report.outcome).toEqual(defer(failure, "a"));
});

// Kills: resetting the retry allowance after each lost execution, or emitting the first loss instead of the final retry result.
test("two consecutive post-exec transport failures produce exactly one retry on another node", async () => {
  const { calls, report } = await run(listed("a", "a", "b", "c"), {
    placement: { retryAfterExec: true },
    attempts: { a: after("transport"), b: after("transport"), c: ok },
  });
  expect(calls).toEqual(["a", "b"]);
  expect(report.outcome).toEqual(defer("transport", "b"));
  expect([...report.downMarks.keys()]).toEqual(["a", "b"]);
});

// Kills: relying on the down mark, which preemption never sets, to keep the retry off the first node.
test("a preempted execution is not retried on the same node", async () => {
  const { calls, report } = await run(listed("a", "a"), {
    placement: { retryAfterExec: true },
    attempts: { a: after("preempted") },
  });
  expect(calls).toEqual(["a"]);
  expect(report.outcome).toEqual(defer("preempted", "a"));
});

// Kills: retrying a possibly executed command by default or when the profile disables it.
test.each([
  ["transport", {}],
  ["preempted", {}],
  ["transport", { retryAfterExec: false }],
  ["preempted", { retryAfterExec: false }],
] as const)("a post-exec %s is not retried under %j", async (reason, placement) => {
  const { calls, report } = await run(listed("a", "b"), {
    placement,
    attempts: { a: after(reason), b: ok },
  });
  expect(calls).toEqual(["a"]);
  expect(report.outcome).toEqual(defer(reason, "a"));
});

const executedTerminal = [
  "client_error",
  "unavailable",
  "unauthorized",
  "ssh",
  "ToolchainMissing",
  "ContractMismatch",
] as const;

// Kills: applying the wider pre-exec list once execution may have begun.
test.each(executedTerminal)("a post-exec %s is final even with retryAfterExec", async (failure) => {
  const { calls } = await run(listed("a", "b"), {
    placement: { retryAfterExec: true },
    attempts: { a: after(failure), b: ok },
  });
  expect(calls).toEqual(["a"]);
});

// Kills: re-placing or marking the node down on a failed check or on a release failure beside a final result.
test.each(["exit 1", "exit 0, release failed"])(
  "a final check result is never retried: %s",
  async (result) => {
    const { calls, report } = await run(listed("a", "b"), {
      placement: { retryAfterExec: true },
      attempts: { a: { kind: "result", result }, b: ok },
    });
    expect(calls).toEqual(["a"]);
    expect(report.outcome).toEqual({ kind: "result", node: "a", result });
    expect(report.downMarks.size).toBe(0);
  },
);

// Kills: writing new marks into the caller's map instead of returning them.
test("the caller's down marks are not modified", async () => {
  const downMarks = new Map<string, DownMark>();
  const report = await runWithCandidates({
    candidates: listed("a"),
    kind: "check",
    placement: {},
    nowMs: NOW,
    downMarks,
    attempt: () => Promise.resolve(before("ssh")),
  });
  expect(downMarks.size).toBe(0);
  expect(report.downMarks.get("a")).toEqual(mark("ssh", LATER));
});
