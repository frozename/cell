import { expect, test } from "bun:test";
import { readdir } from "node:fs/promises";
import { join } from "node:path";

import { cleanup, harness, image, limits, rejectionReason } from "./harness.js";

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
    await state.backend.createUnit({ leaseId: args.leaseId, kind: "terminal", limits, image });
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
    await state.backend.createUnit({ leaseId: "unit-env-nl", kind: "terminal", limits, image });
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

// Kills: the per-exec allowlist check accepts a name the operator never allowed.
test("rejects a client environment key outside the allowlist", async () => {
  const state = await harness({ envAllowlist: ["CI"] });
  try {
    await state.backend.createUnit({ leaseId: "unit-no-env", kind: "terminal", limits, image });
    expect(
      await rejectionReason(
        state.backend.execUnit({
          leaseId: "unit-no-env",
          execId: "no-env-inv",
          argv: ["tool"],
          cwd: ".",
          env: { NOT_ALLOWLISTED: "blocked" },
          stdin: null,
          limits,
          signal: new AbortController().signal,
        }),
      ),
    ).toContain("invalid command environment or arguments");
  } finally {
    await cleanup(state.root);
  }
});

// Kills: writing an env file for an exec that has no client environment.
test("an exec without client environment writes no env file", async () => {
  const state = await harness();
  const leaseId = "unit-no-env";
  try {
    await state.backend.createUnit({ leaseId, kind: "terminal", limits, image });
    await state.backend.startUnit(leaseId);
    const result = await state.backend.execUnit({
      leaseId,
      execId: "no-env",
      argv: ["tool"],
      cwd: ".",
      env: {},
      stdin: null,
      limits,
      signal: new AbortController().signal,
    });
    expect(result.code).toBe(0);
    expect(await rejectionReason(readdir(join(state.root, "exec-env")))).toContain("ENOENT");
  } finally {
    await cleanup(state.root);
  }
});
