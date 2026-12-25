import { expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  type CommandRequest,
  type CommandResult,
  commandResult,
  fixture,
  leaf,
  leafPath,
  root,
} from "./invocation-cgroup-fixture.js";

type Member = ReturnType<typeof Bun.spawn>;

function scriptOf(request: CommandRequest): string {
  return request.argv[request.argv.indexOf("-c") + 1] ?? "";
}

/** Whether the member is still running a moment after the kill returned, once a signal sent by it has landed. */
async function running(member: Member): Promise<boolean> {
  return await Promise.race([member.exited.then(() => false), Bun.sleep(200).then(() => true)]);
}

/**
 * Runs the kill command's own script against a directory that stands in for the leaf. Its pauses
 * between polls return at once: a leaf that never reports frozen is still polled the full hundred
 * times, without a hundred `sleep` launches that take longer than a test may on a slow host.
 */
async function runAgainst(directory: string, request: CommandRequest): Promise<CommandResult> {
  const script = `sleep() { :; }; ${scriptOf(request)}`;
  const child = Bun.spawn(["/bin/sh", "-c", script, "cell-cgroup", directory], {
    stdout: "ignore",
    stderr: "ignore",
  });
  return commandResult(await child.exited);
}

async function withLeaf(work: (directory: string) => Promise<void>): Promise<void> {
  const directory = await mkdtemp(join(tmpdir(), "cell-leaf-"));
  try {
    await work(directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

// Kills: a kill that skips cgroup.kill where the kernel provides it, or freezes the leaf anyway.
test("a leaf with cgroup.kill is killed by that write alone", async () => {
  await withLeaf(async (directory) => {
    await writeFile(join(directory, "cgroup.kill"), "");
    const { boundary, files, onCommand } = fixture();
    onCommand.run = (request): Promise<CommandResult> => runAgainst(directory, request);
    files.set(`${leafPath}/cgroup.events`, "populated 0\n");
    expect(await boundary.killAndProve({ leaf, deadline: 5_000 })).toBe("proven");
    expect(await readFile(join(directory, "cgroup.kill"), "utf8")).toBe("1\n");
    expect(await Bun.file(join(directory, "cgroup.freeze")).exists()).toBe(false);
  });
});

// Kills: a freeze-and-kill fallback that runs without its opt-in, so a host that reported
// invocation isolation unavailable before would pass the probe and switch to gated execs.
test("by default a leaf without cgroup.kill is neither frozen nor killed, and stays unproven", async () => {
  await withLeaf(async (directory) => {
    const member = Bun.spawn(["/bin/sleep", "30"], { stdout: "ignore", stderr: "ignore" });
    try {
      await writeFile(join(directory, "cgroup.events"), "populated 1\nfrozen 1\n");
      await writeFile(join(directory, "cgroup.procs"), `${String(member.pid)}\n`);
      const { boundary, files, onCommand } = fixture();
      onCommand.run = (request): Promise<CommandResult> => runAgainst(directory, request);
      files.set(`${leafPath}/cgroup.events`, "populated 0\n");
      expect(await boundary.killAndProve({ leaf, deadline: 5_000 })).toBe("unproven");
      expect(await running(member)).toBe(true);
      expect(await Bun.file(join(directory, "cgroup.freeze")).exists()).toBe(false);
    } finally {
      member.kill("SIGKILL");
    }
  });
});

// Kills: an opted-in kill that still needs cgroup.kill, so a kernel without it can never prove a
// targeted stop, or one that leaves the leaf frozen after signalling its members.
test("with the opt-in a leaf without cgroup.kill is frozen, each member killed, then thawed", async () => {
  await withLeaf(async (directory) => {
    const member = Bun.spawn(["/bin/sleep", "30"], { stdout: "ignore", stderr: "ignore" });
    try {
      await writeFile(join(directory, "cgroup.events"), "populated 1\nfrozen 1\n");
      await writeFile(join(directory, "cgroup.procs"), `${String(member.pid)}\n`);
      const { boundary, files, onCommand } = fixture({ freezeKill: true });
      onCommand.run = (request): Promise<CommandResult> => runAgainst(directory, request);
      files.set(`${leafPath}/cgroup.events`, "populated 0\n");
      expect(await boundary.killAndProve({ leaf, deadline: 5_000 })).toBe("proven");
      expect(await member.exited).toBe(137);
      expect(member.signalCode).toBe("SIGKILL");
      expect(await readFile(join(directory, "cgroup.freeze"), "utf8")).toBe("0");
    } finally {
      member.kill("SIGKILL");
    }
  });
});

// Kills: signalling a leaf's members before the kernel reports the leaf frozen. The host reads the
// leaf empty, so only the kill script's own failure can leave this stop unproven.
test("a leaf that never reports frozen is left unproven, unsignalled and thawed", async () => {
  await withLeaf(async (directory) => {
    const member = Bun.spawn(["/bin/sleep", "30"], { stdout: "ignore", stderr: "ignore" });
    try {
      await writeFile(join(directory, "cgroup.events"), "populated 1\nfrozen 0\n");
      await writeFile(join(directory, "cgroup.procs"), `${String(member.pid)}\n`);
      const { boundary, files, onCommand } = fixture({ freezeKill: true });
      onCommand.run = (request): Promise<CommandResult> => runAgainst(directory, request);
      files.set(`${leafPath}/cgroup.events`, "populated 0\n");
      expect(await boundary.killAndProve({ leaf, deadline: 5_000 })).toBe("unproven");
      expect(await running(member)).toBe(true);
      expect(await readFile(join(directory, "cgroup.freeze"), "utf8")).toBe("0");
    } finally {
      member.kill("SIGKILL");
    }
  });
});

// Kills: a fallback kill that runs while a signal holds the same leaf frozen, whose thaw on exit
// would let the signal's members exit and free their IDs before the signal reaches them.
test("with the opt-in a kill waits for a signal that holds the same leaf frozen", async () => {
  const { boundary, files, onCommand, requests } = fixture({ freezeKill: true });
  files.set(`${leafPath}/cgroup.events`, "populated 0\n");
  let release = (): void => undefined;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  onCommand.run = async (request): Promise<CommandResult> => {
    if (!scriptOf(request).includes("echo signalled")) return commandResult();
    await held;
    return { ...commandResult(), stdout: new TextEncoder().encode("signalled\n") };
  };
  const signalled = boundary.signalGroup({ leaf, root, sig: "SIGTERM", deadline: 5_000 });
  const stopped = boundary.killAndProve({ leaf, deadline: 5_000 });
  await Bun.sleep(50);
  expect(requests.map(scriptOf).filter((script) => script.includes("cgroup.kill"))).toEqual([]);
  release();
  expect(await signalled).toBe(true);
  expect(await stopped).toBe("proven");
  expect(requests.map(scriptOf).filter((script) => script.includes("cgroup.kill"))).toHaveLength(1);
});
