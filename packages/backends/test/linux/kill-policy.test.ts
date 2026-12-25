import { expect, test } from "bun:test";

import { type CommandRequest, type CommandResult, runPodmanProcess } from "#linux-backend";
import { mayKill } from "#linux-kill-policy";

import { cleanup, harness, image, limits } from "./harness.js";

/** The Podman command a backend request runs, without its storage options and arguments. */
function command({ argv }: CommandRequest): string {
  const [verb = "", action = ""] = argv.slice(argv.indexOf("--runroot") + 2);
  return ["container", "image", "volume"].includes(verb) ? `${verb} ${action}` : verb;
}

// Kills: leaving a query's client on SIGTERM alone, or hard-killing the client of a command that
// changes Podman or host state, whose exit is then no longer proof that the change has ended.
test("a lease's life escalates only for queries and execs", async () => {
  const escalated = new Set<string>();
  const terminated = new Set<string>();
  const run = async (request: CommandRequest): Promise<CommandResult> => {
    (request.escalateKill === true ? escalated : terminated).add(command(request));
    return await runPodmanProcess(request);
  };
  const state = await harness({ internals: { run }, missingOnRepeatRemoval: true });
  try {
    expect((await state.backend.probe()).available).toBe(true);
    const leaseId = "kill-policy";
    await state.backend.listLiveLeaseIds().catch(() => undefined);
    await state.backend.createUnit({ leaseId, kind: "terminal", limits, image });
    await state.backend.reap(leaseId);
    await state.backend.releaseUnit(leaseId);
  } finally {
    await cleanup(state.root);
  }
  expect([...escalated].sort()).toEqual([
    "container exists",
    "exec",
    "info",
    "inspect",
    "ps",
    "volume ls",
  ]);
  expect([...terminated].sort()).toEqual([
    "create",
    "rm",
    "start",
    "stop",
    "unshare",
    "volume create",
    "volume remove",
  ]);
});

// Kills: classifying a command by its noun alone, or by a word that is not in its verb position.
test.each([
  ["image inspect --format {{.Architecture}} image", true],
  ["volume exists cell-x-tmp", true],
  ["volume remove cell-x-tmp", false],
  ["start --attach cell.fetch-x", false],
  ["pause cell-x", false],
  ["unpause cell-x", false],
  ["unshare inspect", false],
  ["--runtime runsc create", false],
  ["image", false],
  ["", false],
] as const)("the client of %j may be killed: %p", (line, expected) => {
  expect(mayKill(line.split(" "))).toBe(expected);
});
