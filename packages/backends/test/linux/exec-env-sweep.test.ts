import { expect, spyOn, test } from "bun:test";
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  rm,
  symlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pid, ppid } from "node:process";

import {
  EXEC_ENV_STALE_AFTER_MS,
  execEnvPath,
  removeExecEnvFile,
  sweepExecEnvDir,
  writeExecEnvFile,
} from "#linux-exec-env-file";

import { cleanup, harness } from "./harness.js";

async function stateRoot(): Promise<string> {
  return await mkdtemp(join(tmpdir(), "cell-env-sweep-"));
}

async function plant(path: string, ageMs = EXEC_ENV_STALE_AFTER_MS * 2): Promise<void> {
  await writeFile(path, "A=b\n", { mode: 0o600 });
  const when = new Date(Date.now() - ageMs);
  await utimes(path, when, when);
}

async function waitFor(done: () => Promise<boolean>): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (!(await done())) {
    if (Date.now() > deadline) throw new Error("the sweep did not finish");
    await Bun.sleep(5);
  }
}

// A pid that cannot belong to a live process: beyond the kernel's pid_max.
const DEAD_PID = 2_147_483_646;
const UUID = "123e4567-e89b-12d3-a456-426614174000";

// Kills: mkdir's mode applies only to a new directory, so a pre-existing 0755 exec-env stays open.
test("tightens a pre-existing exec-env directory to 0700", async () => {
  const root = await stateRoot();
  const dir = join(root, "exec-env");
  try {
    await mkdir(dir, { mode: 0o755 });
    await chmod(dir, 0o755);
    await writeExecEnvFile(root, dir, execEnvPath(dir), { CI: "1" }, () => undefined);
    expect((await lstat(dir)).mode & 0o777).toBe(0o700);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

// Kills: an exec-env that is a symlink to another directory is accepted and written through.
test("refuses an exec-env that is a symlink", async () => {
  const root = await stateRoot();
  const dir = join(root, "exec-env");
  const elsewhere = join(root, "elsewhere");
  try {
    await mkdir(elsewhere, { mode: 0o755 });
    await symlink(elsewhere, dir);
    let failure: unknown;
    try {
      await writeExecEnvFile(root, dir, execEnvPath(dir), { CI: "1" }, () => undefined);
    } catch (error) {
      failure = error;
    }
    expect(failure).toBeInstanceOf(Error);
    expect(await readdir(elsewhere)).toEqual([]);
    expect((await lstat(elsewhere)).mode & 0o777).toBe(0o755);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

// Kills: env files left by a crashed host process are never removed.
test("sweeps stale files of dead processes and keeps everything else", async () => {
  const root = await stateRoot();
  const dir = join(root, "exec-env");
  try {
    await mkdir(dir, { mode: 0o700 });
    const stale = join(dir, `${String(DEAD_PID)}-${UUID}`);
    const fresh = join(dir, `${String(DEAD_PID)}-${UUID.replace("123e", "223e")}`);
    const livePid = join(dir, `${String(ppid)}-${UUID}`);
    const unmarked = join(dir, "operator-notes");
    await plant(stale);
    await plant(fresh, 1_000);
    await plant(livePid);
    await plant(unmarked);
    const outside = join(root, "outside");
    await writeFile(outside, "keep");
    await symlink(outside, join(dir, `${String(DEAD_PID)}-${UUID.replace("123e", "323e")}`));
    await sweepExecEnvDir(root, dir);
    expect((await readdir(dir)).sort()).toEqual(
      [
        `${String(DEAD_PID)}-${UUID.replace("123e", "223e")}`,
        `${String(DEAD_PID)}-${UUID.replace("123e", "323e")}`,
        `${String(ppid)}-${UUID}`,
        "operator-notes",
      ].sort(),
    );
    expect(await Bun.file(stale).exists()).toBe(false);
    expect(await Bun.file(outside).text()).toBe("keep");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

// Kills: a sweep deletes the env file of an exec this process launched and has not finished.
test("keeps the files of execs this process launched", async () => {
  const root = await stateRoot();
  const dir = join(root, "exec-env");
  try {
    const path = execEnvPath(dir);
    await writeExecEnvFile(root, dir, path, { CI: "1" }, () => undefined);
    const when = new Date(Date.now() - EXEC_ENV_STALE_AFTER_MS * 2);
    await utimes(path, when, when);
    await sweepExecEnvDir(root, dir);
    expect(await Bun.file(path).exists()).toBe(true);
    const orphan = join(dir, `${String(pid)}-${UUID}`);
    await plant(orphan);
    await sweepExecEnvDir(root, dir);
    expect(await Bun.file(orphan).exists()).toBe(false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

// Kills: treating a file as live for good because its removal failed when the exec ended.
test("sweeps a finished exec's file whose removal failed", async () => {
  const root = await stateRoot();
  const dir = join(root, "exec-env");
  try {
    const path = execEnvPath(dir);
    await writeExecEnvFile(root, dir, path, { CI: "1" }, () => undefined);
    await chmod(dir, 0o500);
    await removeExecEnvFile(root, path);
    await chmod(dir, 0o700);
    expect(await Bun.file(path).exists()).toBe(true);
    const when = new Date(Date.now() - EXEC_ENV_STALE_AFTER_MS * 2);
    await utimes(path, when, when);
    await sweepExecEnvDir(root, dir);
    expect(await Bun.file(path).exists()).toBe(false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

// Kills: a sweep failure is swallowed instead of reported.
test("reports a sweep that cannot read the directory", async () => {
  const root = await stateRoot();
  const dir = join(root, "exec-env");
  try {
    await mkdir(dir, { mode: 0o700 });
    await plant(join(dir, `${String(DEAD_PID)}-${UUID}`));
    await mkdir(join(dir, "sub"));
    await chmod(dir, 0o000);
    let failure: unknown;
    try {
      await sweepExecEnvDir(root, dir);
    } catch (error) {
      failure = error;
    } finally {
      await chmod(dir, 0o700);
    }
    expect(failure).toBeInstanceOf(Error);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

// Kills: tying the sweep to lease reclaim, which a start-up without leases skips.
test("the first backend probe sweeps stale exec env files", async () => {
  const state = await harness();
  const dir = join(state.root, "exec-env");
  try {
    await mkdir(dir, { mode: 0o700 });
    const stale = join(dir, `${String(DEAD_PID)}-${UUID}`);
    await plant(stale);
    await state.backend.probe();
    await waitFor(async () => !(await Bun.file(stale).exists()));
    expect(await Bun.file(stale).exists()).toBe(false);
  } finally {
    await cleanup(state.root);
  }
});

// Kills: requiring an exec to sweep young startup files, or repeating with no young files.
test("defers young env files and sweeps them without an exec", async () => {
  const pending: { sweep: () => Promise<void>; delay: number }[] = [];
  const internals = {
    scheduleEnvSweep: (sweep: () => Promise<void>, delay: number): void => {
      pending.push({ sweep, delay });
    },
  };
  const state = await harness({ internals });
  const dir = join(state.root, "exec-env");
  const orphan = join(dir, `${String(DEAD_PID)}-${UUID}`);
  const now = Date.now();
  const clock = spyOn(Date, "now");
  try {
    await mkdir(dir, { mode: 0o700 });
    await plant(orphan, 0);
    await Promise.all([state.backend.probe(), state.backend.probe()]);
    await waitFor(() => Promise.resolve(pending.length > 0));
    expect(await Bun.file(orphan).exists()).toBe(true);
    expect(pending).toHaveLength(1);
    const first = pending.shift();
    if (first === undefined) throw new Error("expected a deferred sweep");
    expect(first.delay).toBeGreaterThan(EXEC_ENV_STALE_AFTER_MS);
    await first.sweep();
    expect(await Bun.file(orphan).exists()).toBe(true);
    expect(pending).toHaveLength(1);
    clock.mockReturnValue(now + EXEC_ENV_STALE_AFTER_MS * 2);
    await pending.shift()?.sweep();
    expect(await Bun.file(orphan).exists()).toBe(false);
    expect(pending).toHaveLength(0);
  } finally {
    clock.mockRestore();
    await cleanup(state.root);
  }
});

// Kills: sweeping by pathname without requiring a trusted parent for the verified directory.
test("does not sweep files below a writable parent", async () => {
  const root = await stateRoot();
  const dir = join(root, "exec-env");
  const orphan = join(dir, `${String(DEAD_PID)}-${UUID}`);
  try {
    await mkdir(dir, { mode: 0o700 });
    await plant(orphan);
    await chmod(root, 0o770);
    const failure = await sweepExecEnvDir(root, dir).catch((error: unknown) => error);
    expect(await Bun.file(orphan).exists()).toBe(true);
    expect(failure instanceof Error ? failure.message : "").toContain("exec env parent");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
