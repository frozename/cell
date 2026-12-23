import type { MakeDirectoryOptions } from "node:fs";

import { expect, spyOn, test } from "bun:test";
import { readdir } from "node:fs/promises";
import * as fsp from "node:fs/promises";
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

/** Runs `during` as each env file under `execEnv` is written, before the write completes. */
function duringEnvWrite(execEnv: string, during: () => void): { mockRestore: () => void } {
  const real = fsp.writeFile;
  const writeAs = async (file: string, data: string, options: object): Promise<void> => {
    if (file.startsWith(`${execEnv}/`)) during();
    await real(file, data, options);
  };
  return spyOn(fsp, "writeFile").mockImplementation(writeAs as typeof fsp.writeFile);
}

// Kills: launching an invocation that was stopped while its env file was being written.
test("does not launch an invocation stopped while its env file is written", async () => {
  const state = await harness();
  const leaseId = "unit-env-stop";
  const execId = "env-stop-inv";
  const stops: Promise<unknown>[] = [];
  const write = duringEnvWrite(join(state.root, "exec-env"), () => {
    stops.push(state.backend.stopInvocation(leaseId, execId));
  });
  try {
    await state.backend.createUnit({ leaseId, kind: "terminal", limits, image });
    const exec = state.backend.execUnit({
      leaseId,
      execId,
      argv: ["tool"],
      cwd: ".",
      env: { CI: "value" },
      stdin: null,
      limits,
      signal: new AbortController().signal,
    });
    expect(await rejectionReason(exec)).toContain("invocation cancelled before launch");
    expect(stops).toHaveLength(1);
    await Promise.all(stops);
    expect(await Bun.file(state.argvLog).text()).not.toContain("\ntool\n");
  } finally {
    write.mockRestore();
    await cleanup(state.root);
  }
});

// Kills: writing the env file of an invocation that was stopped while its env directory was being
// secured, which puts the client's environment on disk for an exec that can no longer launch.
test("writes no env file for an invocation stopped while its env directory is secured", async () => {
  const state = await harness();
  const leaseId = "unit-env-dir-stop";
  const execId = "env-dir-stop-inv";
  const execEnv = join(state.root, "exec-env");
  const stops: Promise<unknown>[] = [];
  const written: string[] = [];
  const realMkdir = fsp.mkdir;
  const mkdirAs = async (
    path: string,
    options: MakeDirectoryOptions & { recursive: true },
  ): Promise<string | undefined> => {
    if (path === execEnv && stops.length === 0)
      stops.push(state.backend.stopInvocation(leaseId, execId));
    return await realMkdir(path, options);
  };
  const realWrite = fsp.writeFile;
  const writeAs = async (file: string, data: string, options: object): Promise<void> => {
    if (file.startsWith(`${execEnv}/`)) written.push(file);
    await realWrite(file, data, options);
  };
  const mkdir = spyOn(fsp, "mkdir").mockImplementation(mkdirAs as typeof fsp.mkdir);
  const write = spyOn(fsp, "writeFile").mockImplementation(writeAs as typeof fsp.writeFile);
  try {
    await state.backend.createUnit({ leaseId, kind: "terminal", limits, image });
    const exec = state.backend.execUnit({
      leaseId,
      execId,
      argv: ["tool"],
      cwd: ".",
      env: { CI: "value" },
      stdin: null,
      limits,
      signal: new AbortController().signal,
    });
    expect(await rejectionReason(exec)).toContain("invocation cancelled before launch");
    expect(stops).toHaveLength(1);
    await Promise.all(stops);
    expect(written).toEqual([]);
  } finally {
    mkdir.mockRestore();
    write.mockRestore();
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
