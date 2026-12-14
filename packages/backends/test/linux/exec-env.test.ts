import { expect, test } from "bun:test";
import { readdir } from "node:fs/promises";
import { join } from "node:path";

import { cleanup, harness, limits, rejectionReason } from "./harness.js";

// Kills: a failed launch leaves the client env file behind in the state root.
test("removes the exec env file when a launch fails", async () => {
  const state = await harness();
  const execEnv = join(state.root, "exec-env");
  const args = {
    leaseId: "unit-env-file",
    execId: "env-file-inv",
    argv: ["tool"],
    cwd: ".",
    env: { CI: "value" },
    stdin: null,
    limits,
    signal: new AbortController().signal,
  } as const;
  try {
    await state.backend.execUnit(args);
    expect(await readdir(execEnv)).toEqual([]);
    expect(await rejectionReason(state.backend.execUnit(args))).toContain("duplicate exec id");
    expect(await readdir(execEnv)).toEqual([]);
  } finally {
    await cleanup(state.root);
  }
});

// Kills: a line break in a client env value reaches the env file or Podman.
test("rejects a client environment value containing a line break", async () => {
  const state = await harness();
  try {
    expect(
      await rejectionReason(
        state.backend.execUnit({
          leaseId: "unit-env-nl",
          execId: "env-nl-inv",
          argv: ["tool"],
          cwd: ".",
          env: { CI: "before\nafter" },
          stdin: null,
          limits,
          signal: new AbortController().signal,
        }),
      ),
    ).toContain("invalid command environment or arguments");
    expect(await Bun.file(join(state.root, "exec-env")).exists()).toBe(false);
  } finally {
    await cleanup(state.root);
  }
});
