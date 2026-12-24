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
} from "./invocation-cgroup-fixture.js";

/** Runs the kill command's own script against a directory that stands in for the leaf. */
async function runAgainst(directory: string, request: CommandRequest): Promise<CommandResult> {
  const script = request.argv.at(-3) ?? "";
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

// Kills: a kill that needs cgroup.kill, so a kernel without it can never prove a targeted stop,
// or one that leaves the leaf frozen after signalling its members.
test("a leaf without cgroup.kill is frozen, each member killed, then thawed", async () => {
  await withLeaf(async (directory) => {
    const member = Bun.spawn(["/bin/sleep", "30"], { stdout: "ignore", stderr: "ignore" });
    try {
      await writeFile(join(directory, "cgroup.events"), "populated 1\nfrozen 1\n");
      await writeFile(join(directory, "cgroup.procs"), `${String(member.pid)}\n`);
      const { boundary, files, onCommand } = fixture();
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

// Kills: signalling a leaf's members before the kernel reports the leaf frozen.
test("a leaf that never reports frozen is left unproven and thawed", async () => {
  await withLeaf(async (directory) => {
    const member = Bun.spawn(["/bin/sleep", "30"], { stdout: "ignore", stderr: "ignore" });
    try {
      await writeFile(join(directory, "cgroup.events"), "populated 1\nfrozen 0\n");
      await writeFile(join(directory, "cgroup.procs"), `${String(member.pid)}\n`);
      const { boundary, files, onCommand } = fixture();
      onCommand.run = (request): Promise<CommandResult> => runAgainst(directory, request);
      files.set(`${leafPath}/cgroup.events`, "populated 1\n");
      expect(await boundary.killAndProve({ leaf, deadline: 5_000 })).toBe("unproven");
      expect(member.exitCode).toBeNull();
      expect(await readFile(join(directory, "cgroup.freeze"), "utf8")).toBe("0");
    } finally {
      member.kill("SIGKILL");
    }
  });
});
