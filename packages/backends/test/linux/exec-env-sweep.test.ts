import type { Stats } from "node:fs";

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
import * as fsp from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pid, ppid } from "node:process";

import {
  EXEC_ENV_STALE_AFTER_MS,
  execEnvPath,
  ExecEnvSweep,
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

const SWEEP_FAILED = "exec env sweep could not remove stale files";

/**
 * Reports `path` as owned by another identity, which no unprivileged test can arrange on disk,
 * until restored. Every other path, and every other field, is what the file system reports.
 */
function ownedByAnother(path: string): { mockRestore: () => void } {
  const real = fsp.lstat;
  const lstatAs = async (target: string, options?: { bigint?: false }): Promise<Stats> => {
    const info = await real(target, options);
    if (target !== path) return info;
    const copy = Object.create(Object.getPrototypeOf(info) as object) as Stats;
    return Object.assign(copy, info, { uid: info.uid + 1 });
  };
  return spyOn(fsp, "lstat").mockImplementation(lstatAs as typeof fsp.lstat);
}

/** Makes the next removal fail as a file the service may not unlink would, until restored. */
function refuseNextRemoval(): { mockRestore: () => void } {
  return spyOn(fsp, "rm").mockImplementationOnce(() =>
    Promise.reject(Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" })),
  );
}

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

// Kills: dropping the type check of the exec-env path, which leaves an operator who finds a file
// there with an open() error instead of the refusal that names what is wrong with the path.
test("a sweep refuses an exec-env path that is a regular file and leaves it alone", async () => {
  const root = await stateRoot();
  const dir = join(root, "exec-env");
  try {
    await writeFile(dir, "not a directory\n", { mode: 0o644 });
    expect(await sweepExecEnvDir(root, dir).catch((error: unknown) => String(error))).toBe(
      "Error: exec env directory is not a private service directory",
    );
    expect(await Bun.file(dir).text()).toBe("not a directory\n");
    expect((await lstat(dir)).mode & 0o777).toBe(0o644);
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

// Kills: reporting a sweep as clean when a stale file could not be removed.
test("reports a stale file the sweep could not remove", async () => {
  const root = await stateRoot();
  const dir = join(root, "exec-env");
  const stale = join(dir, `${String(DEAD_PID)}-${UUID}`);
  const removal = refuseNextRemoval();
  try {
    await mkdir(dir, { mode: 0o700 });
    await plant(stale);
    const failure = await sweepExecEnvDir(root, dir).catch((error: unknown) => error);
    expect(failure instanceof Error ? failure.message : "").toBe(SWEEP_FAILED);
    expect(await Bun.file(stale).exists()).toBe(true);
  } finally {
    removal.mockRestore();
    await rm(root, { recursive: true, force: true });
  }
});

// Kills: stranding the young files of a pass in which a stale file could not be removed.
test("a sweep that could not remove a stale file still revisits its young files", async () => {
  const root = await stateRoot();
  const dir = join(root, "exec-env");
  const scheduled: number[] = [];
  const sweep = new ExecEnvSweep(root, dir, (_run, delay) => {
    scheduled.push(delay);
  });
  const removal = refuseNextRemoval();
  try {
    await mkdir(dir, { mode: 0o700 });
    await plant(join(dir, `${String(DEAD_PID)}-${UUID}`));
    await plant(join(dir, `${String(DEAD_PID)}-${UUID.replace("123e", "223e")}`), 0);
    const failure = await sweep.run().catch((error: unknown) => error);
    expect(failure instanceof Error ? failure.message : "").toBe(SWEEP_FAILED);
    expect(scheduled).toEqual([EXEC_ENV_STALE_AFTER_MS + 1_000]);
  } finally {
    removal.mockRestore();
    await rm(root, { recursive: true, force: true });
  }
});

// Kills: trusting an exec env directory, a parent or an env file that another identity owns.
test.each(["directory", "parent", "file"] as const)(
  "does not sweep when the %s is owned by another identity",
  async (owned) => {
    const root = await stateRoot();
    const dir = join(root, "exec-env");
    const stale = join(dir, `${String(DEAD_PID)}-${UUID}`);
    const owner = ownedByAnother({ directory: dir, parent: root, file: stale }[owned]);
    try {
      await mkdir(dir, { mode: 0o700 });
      await plant(stale);
      const outcome = await sweepExecEnvDir(root, dir).catch((error: unknown) => error);
      expect(outcome instanceof Error ? outcome.message : outcome).toEqual(
        {
          directory: "exec env directory is not a private service directory",
          parent:
            "exec env parent must be a service- or root-owned directory without group or other write access",
          file: false,
        }[owned],
      );
      expect(await Bun.file(stale).exists()).toBe(true);
    } finally {
      owner.mockRestore();
      await rm(root, { recursive: true, force: true });
    }
  },
);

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

// Kills: treating a host process the service may not signal, such as PID 1, as dead.
test("keeps the stale file of a live process the service cannot signal", async () => {
  const root = await stateRoot();
  const dir = join(root, "exec-env");
  const owned = join(dir, `1-${UUID}`);
  try {
    await mkdir(dir, { mode: 0o700 });
    await plant(owned);
    await sweepExecEnvDir(root, dir);
    expect(await Bun.file(owned).exists()).toBe(true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

// Kills: removing a stale directory or a file whose name only starts like an env file.
test("leaves directories and names with a suffix alone", async () => {
  const root = await stateRoot();
  const dir = join(root, "exec-env");
  const directory = join(dir, `${String(DEAD_PID)}-${UUID}`);
  const suffixed = join(dir, `${String(DEAD_PID)}-${UUID}.bak`);
  try {
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const when = new Date(Date.now() - EXEC_ENV_STALE_AFTER_MS * 2);
    await utimes(directory, when, when);
    await plant(suffixed);
    expect(await sweepExecEnvDir(root, dir)).toBe(false);
    expect((await readdir(dir)).sort()).toEqual(
      [`${String(DEAD_PID)}-${UUID}`, `${String(DEAD_PID)}-${UUID}.bak`].sort(),
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

// Kills: moving the stale age off five minutes, or keeping a file exactly at the stale age.
test("a file is stale from exactly five minutes after its last change", async () => {
  const root = await stateRoot();
  const dir = join(root, "exec-env");
  const young = join(dir, `${String(DEAD_PID)}-${UUID}`);
  const due = join(dir, `${String(DEAD_PID)}-${UUID.replace("123e", "223e")}`);
  try {
    await mkdir(dir, { mode: 0o700 });
    await plant(young, 2 * 60_000);
    expect(await sweepExecEnvDir(root, dir)).toBe(true);
    expect(await Bun.file(young).exists()).toBe(true);
    await rm(young);
    await plant(due);
    const changed = (await lstat(due)).mtimeMs;
    expect(await sweepExecEnvDir(root, dir, changed + 5 * 60_000)).toBe(false);
    expect(await Bun.file(due).exists()).toBe(false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

// Kills: failing a sweep because the exec env directory has not been created yet.
test("a sweep before the first exec finds nothing to do", async () => {
  const root = await stateRoot();
  try {
    expect(await sweepExecEnvDir(root, join(root, "exec-env"))).toBe(false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

// Kills: trusting a parent that other users may write, or a parent that is a symlink.
test.each(["other-writable", "symlink"] as const)(
  "does not sweep files below a %s parent",
  async (parent) => {
    const root = await stateRoot();
    const real = join(root, "real");
    const via = parent === "symlink" ? join(root, "link") : real;
    const orphan = join(real, "exec-env", `${String(DEAD_PID)}-${UUID}`);
    try {
      await mkdir(join(real, "exec-env"), { recursive: true, mode: 0o700 });
      await chmod(real, parent === "symlink" ? 0o755 : 0o707);
      await symlink(real, join(root, "link"));
      await plant(orphan);
      const failure = await sweepExecEnvDir(root, join(via, "exec-env")).catch(
        (error: unknown) => error,
      );
      expect(await Bun.file(orphan).exists()).toBe(true);
      expect(failure instanceof Error ? failure.message : "").toContain("exec env parent");
    } finally {
      await chmod(real, 0o755);
      await rm(root, { recursive: true, force: true });
    }
  },
);

// Kills: sweeping on every start, or scheduling one revisit per pass that saw young files.
test("one sweeper starts once and schedules one revisit at a time", async () => {
  const root = await stateRoot();
  const dir = join(root, "exec-env");
  const scheduled: number[] = [];
  const sweep = new ExecEnvSweep(root, dir, (_run, delay) => {
    scheduled.push(delay);
  });
  const errors = spyOn(console, "error").mockImplementation(() => undefined);
  try {
    await mkdir(dir, { mode: 0o700 });
    await plant(join(dir, `${String(DEAD_PID)}-${UUID}`), 0);
    await sweep.run();
    await sweep.run();
    expect(scheduled).toEqual([EXEC_ENV_STALE_AFTER_MS + 1_000]);
    await chmod(root, 0o770);
    sweep.start();
    await sweep.run().catch(() => undefined);
    sweep.start();
    await sweep.run().catch(() => undefined);
    expect(errors).toHaveBeenCalledTimes(1);
  } finally {
    errors.mockRestore();
    await chmod(root, 0o700);
    await rm(root, { recursive: true, force: true });
  }
});
