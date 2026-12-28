import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { GitImportContainer } from "#linux-git-import-container";
import { GitImportGate } from "#linux-git-import-gate";

import { crafted, fakePodman, FixtureRepo } from "./git-fixture.js";
import { cleanup, harness } from "./harness.js";

const image = `localhost/cell-linux-sandbox@sha256:${"e".repeat(64)}`;
const unavailable = { ok: false, reason: "unavailable" } as const;
const suffix = "0123456789abcdef01234567";

let root = "";
let podman = "";
let bundle: { head: string; body: Uint8Array };
let errors: ReturnType<typeof spyOn<Console, "error">>;

/** The switches the fake reads on every call, each a file under the root. */
type Switch =
  | "hold"
  | "ignore-stop"
  | "fail-run"
  | "late"
  | "leave-late"
  | "leave-none"
  | "leave-attached"
  | "kill-client"
  | "finish"
  | "rm-fails"
  | "rm-lies"
  | "exists-fails"
  | "exists-noisy"
  | "exists-held"
  | "ps-fails";
const set = (name: Switch): Promise<void> => writeFile(join(root, name), "");
const unset = (name: Switch): Promise<void> => rm(join(root, name), { force: true });

const containers = async (): Promise<string[]> => (await readdir(join(root, "containers"))).sort();
const calls = async (): Promise<string[]> =>
  (await readFile(join(root, "calls"), "utf8")).split("\n").filter((call) => call !== "");

/**
 * A fake Podman that keeps a file for each container it runs. `hold` makes a run wait until it
 * is stopped, for at most about 20 seconds, and leaves its container behind, as a stopped client
 * does. With `late` the client creates its container only once `finish` exists. The `leave-`
 * switches make it leave a process that holds its output: one that creates the container after
 * `finish`, one that ends then without a container, or one that ends with its container. The
 * client then waits for its stop, or with `kill-client` is killed at once.
 */
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "cell-git-removal-"));
  await mkdir(join(root, "containers"));
  await writeFile(join(root, "calls"), "");
  const git = await fakePodman(root);
  podman = join(root, "podman");
  await writeFile(
    podman,
    `#!/bin/sh
cd '${root}'
for last do :; done
case "$1" in
  run)
    name=$5
    echo "run $name" >> calls
    finished() { while [ -d '${root}' ] && [ ! -e finish ]; do /bin/sleep 0.02; done; }
    if [ -e late ]; then finished; : > "containers/$name"; exit 0; fi
    left=
    if [ -e leave-late ]; then left=1; ( finished; : > "containers/$name"; echo late >> calls ) & fi
    if [ -e leave-none ]; then left=1; finished & fi
    if [ -e leave-attached ]; then
      left=1; : > "containers/$name"
      while [ -e "containers/$name" ]; do /bin/sleep 0.02; done &
    fi
    if [ -n "$left" ]; then
      : > left
      if [ -e kill-client ]; then kill -KILL $$; fi
      exec /bin/sleep 20
    fi
    : > "containers/$name"
    if [ -e ignore-stop ]; then
      trap '' TERM; i=0; while [ $i -lt 400 ]; do /bin/sleep 0.05; i=$((i+1)); done
    fi
    if [ -e hold ]; then exec /bin/sleep 20; fi
    if [ -e fail-run ]; then exit 1; fi
    '${git.path}' "$@"; status=$?
    /bin/rm -f "containers/$name"
    exit $status ;;
  rm)
    echo "rm $last" >> calls
    if [ -e rm-fails ]; then exit 125; fi
    if [ -e rm-lies ]; then exit 0; fi
    /bin/rm -f "containers/$last" ;;
  container)
    echo "exists $last" >> calls
    if [ -e exists-fails ]; then exit 125; fi
    if [ -e exists-noisy ]; then echo 'store is locked' >&2; exit 1; fi
    if [ -e exists-held ]; then /bin/sleep 1 & exit 1; fi
    [ -e "containers/$last" ] ;;
  ps)
    echo ps >> calls
    if [ -e ps-fails ]; then exit 125; fi
    /bin/ls containers ;;
esac
`,
  );
  await chmod(podman, 0o755);
  const repo = await FixtureRepo.create(root, "sha1");
  const oid = await repo.blob("hello");
  const head = await repo.commit(await repo.tree([{ mode: "100644", name: "a", oid }]));
  bundle = { head, body: crafted("sha1", head, await repo.pack(head)) };
  errors = spyOn(console, "error").mockImplementation(() => undefined);
}, 30_000);

afterEach(async () => {
  errors.mockRestore();
  await rm(root, { recursive: true, force: true });
});

const access = (): { podman: string[]; podmanEnv: Record<string, string> } => ({
  podman: [podman],
  podmanEnv: {},
});

function importWith(gate: GitImportGate, signal?: AbortSignal): Promise<unknown> {
  return gate.importer({ ...access(), image }).import(bundle.head, bundle.body, signal);
}

async function eventually(check: () => Promise<boolean>): Promise<void> {
  for (let attempt = 0; attempt < 500; attempt += 1) {
    if (await check()) return;
    await Bun.sleep(20);
  }
  throw new Error("condition was not reached");
}

const runs = async (): Promise<number> =>
  (await calls()).filter((call) => call.startsWith("run ")).length;

/** Starts an import that holds and aborts it once its container exists. */
async function abortedImport(gate: GitImportGate): Promise<unknown> {
  await set("hold");
  const before = (await containers()).length;
  const lifetime = new AbortController();
  const importing = importWith(gate, lifetime.signal);
  await eventually(async () => (await containers()).length > before);
  lifetime.abort();
  const result = await importing;
  await unset("hold");
  return result;
}

const imported = async (gate: GitImportGate): Promise<boolean> =>
  Bun.deepEquals(await importWith(gate), {
    ok: true,
    head: bundle.head,
    entries: [{ path: "a", type: "file", mode: 0o644, data: new TextEncoder().encode("hello") }],
  });

// Kills: freeing an import's slot when its container's removal failed, only claimed to succeed or
// could not be checked; dropping that outcome without a log line; or never trying again, so the
// slot stays taken after the container is gone.
test.each(["rm-fails", "rm-lies", "exists-fails", "exists-noisy", "exists-held"] as const)(
  "with %s an aborted import keeps its slot until its container is proven gone",
  async (fault) => {
    const gate = new GitImportGate(1);
    await set(fault);
    expect(await abortedImport(gate)).toEqual(unavailable);
    const name = (await calls())[0]?.slice("run ".length) ?? "";
    expect(name).toMatch(/^cell-git-import-[1-9][0-9]*-[0-9a-f]{24}$/u);
    const attempts = async (): Promise<number> =>
      (await calls()).filter((call) => call === `rm ${name}`).length;
    expect(await attempts()).toBe(1);
    expect(await importWith(gate)).toEqual(unavailable);
    await eventually(async () => (await attempts()) >= 2);
    expect(await importWith(gate)).toEqual(unavailable);
    expect(await runs()).toBe(1);
    expect(errors.mock.calls).toEqual([[`git import container not proven removed: ${name}`]]);
    await unset(fault);
    await eventually(() => imported(gate));
    expect(await containers()).toEqual([]);
  },
  30_000,
);

// Kills: waiting for a client that ignores its stop.
test("a client that ignores its stop is ended before its container is proven gone", async () => {
  const gate = new GitImportGate(1);
  await set("ignore-stop");
  const started = performance.now();
  expect(await abortedImport(gate)).toEqual(unavailable);
  expect(performance.now() - started).toBeLessThan(15_000);
  expect(await containers()).toEqual([]);
  expect(errors.mock.calls).toEqual([]);
  await unset("ignore-stop");
  expect(await imported(gate)).toBe(true);
}, 30_000);

// Kills: calling a container gone because Podman does not know it, while the client that creates
// it has not exited and could still do so; never proving it gone once that client has; or not
// removing a container that appeared while the removal waited for the client.
test("a container is not proven gone before its client has exited", async () => {
  const container = GitImportContainer.create(access());
  await set("late");
  const running = container.run({
    argv: [podman, "run", "--rm", "--interactive", "--name", container.name],
    env: {},
  });
  await eventually(async () => (await runs()) === 1);
  expect(await container.remove()).toBe(false);
  expect(errors.mock.calls).toEqual([
    [`git import container not proven removed: ${container.name}`],
  ]);
  const removals = async (): Promise<number> =>
    (await calls()).filter((call) => call.startsWith("rm ")).length;
  const before = await removals();
  const removing = container.remove();
  await eventually(async () => (await removals()) > before);
  // Lets that removal end, so that only another one can remove the container.
  await Bun.sleep(200);
  await set("finish");
  expect(await removing).toBe(true);
  await running;
  expect(await containers()).toEqual([]);
}, 30_000);

/** Runs an import whose client leaves a process behind, and stops it unless it is killed. */
async function importLeaving(gate: GitImportGate, left: Switch, killed: boolean): Promise<void> {
  await set(left);
  if (killed) await set("kill-client");
  const lifetime = new AbortController();
  const importing = importWith(gate, lifetime.signal);
  await eventually(() => Bun.file(join(root, "left")).exists());
  if (!killed) lifetime.abort();
  // A killed client's exit code is that of a container the kernel killed.
  expect(await importing).toEqual(killed ? { ok: false, reason: "resource-limit" } : unavailable);
  await unset(left);
  await unset("kill-client");
}

// Kills: taking the client's exit for the end of the creation while a process it left still holds
// its output, so that the slot is free before a container that process creates; or keeping the
// slot for good once that process has ended.
test.each([
  ["stopped", "creates the container", "leave-late", false],
  ["stopped", "creates nothing", "leave-none", false],
  ["killed", "creates the container", "leave-late", true],
  ["killed", "creates nothing", "leave-none", true],
] as const)(
  "a %s client's process that later %s keeps the slot until it ends",
  async (_end, _outcome, left, killed) => {
    const gate = new GitImportGate(1);
    await importLeaving(gate, left, killed);
    expect(await importWith(gate)).toEqual(unavailable);
    expect(await runs()).toBe(1);
    expect(errors.mock.calls).toHaveLength(1);
    await set("finish");
    if (left === "leave-late") await eventually(async () => (await calls()).includes("late"));
    await eventually(() => imported(gate));
    expect(await containers()).toEqual([]);
    expect(errors.mock.calls).toHaveLength(1);
  },
  30_000,
);

// Kills: leaving the slot to a later import when the removal of the container is what ends the
// process the client left, or waiting for that process before the removal.
test("a stopped import whose container still ran frees its slot at once", async () => {
  const gate = new GitImportGate(1);
  const started = performance.now();
  await importLeaving(gate, "leave-attached", false);
  expect(performance.now() - started).toBeLessThan(5_000);
  expect(await containers()).toEqual([]);
  expect(errors.mock.calls).toEqual([]);
  expect(await imported(gate)).toBe(true);
}, 30_000);

// Kills: asking Podman anything more for an import that ran to its end.
test("an import that ran to its end makes no other Podman call", async () => {
  expect(await imported(new GitImportGate(1))).toBe(true);
  expect(await calls()).toHaveLength(1);
  expect(await runs()).toBe(1);
}, 30_000);

// Kills: counting an unproven container against every slot, or not against the bound at all once
// another slot is free.
test("an unproven container takes one slot of the bound", async () => {
  const gate = new GitImportGate(2);
  await set("rm-fails");
  expect(await abortedImport(gate)).toEqual(unavailable);
  expect(await imported(gate)).toBe(true);
  expect(await abortedImport(gate)).toEqual(unavailable);
  const before = await runs();
  expect(await importWith(gate)).toEqual(unavailable);
  expect(await runs()).toBe(before);
}, 30_000);

// Kills: trusting a client that failed to have removed its container, so one left running is
// neither removed nor counted.
test("a failed import removes the container it left and frees its slot", async () => {
  const gate = new GitImportGate(1);
  await set("fail-run");
  expect(await importWith(gate)).toEqual({ ok: false, reason: "integrity" });
  expect(await containers()).toEqual([]);
  await unset("fail-run");
  expect(await imported(gate)).toBe(true);
  expect(errors.mock.calls).toEqual([]);
}, 30_000);

// Kills: taking a slot for good when Podman could not even be started.
test("an import whose client never started keeps no slot", async () => {
  const gate = new GitImportGate(1);
  const missing = gate.importer({ podman: [join(root, "absent")], podmanEnv: {}, image });
  expect(await missing.import(bundle.head, bundle.body)).toEqual(unavailable);
  expect(errors.mock.calls).toEqual([]);
  expect(await imported(gate)).toBe(true);
}, 30_000);

const leave = async (pid: number | string): Promise<string> => {
  const name = `cell-git-import-${String(pid)}-${suffix}`;
  await writeFile(join(root, "containers", name), "");
  return name;
};

async function exitedPid(): Promise<number> {
  const child = Bun.spawn(["/usr/bin/true"]);
  await child.exited;
  return child.pid;
}

// Kills: a sweep that leaves an exited process's container, or one under this process's reused
// id; that removes a container of another live process, of this process, or under a name whose
// owner it cannot tell; or that does not count a leftover against the bound.
test("the sweep removes only import containers no live process owns", async () => {
  const other = Bun.spawn(["/bin/sleep", "20"]);
  const running = new GitImportGate(1);
  const lifetime = new AbortController();
  let importing: Promise<unknown> = Promise.resolve();
  try {
    await set("hold");
    importing = importWith(running, lifetime.signal);
    await eventually(async () => (await containers()).length === 1);
    const kept = await containers();
    await unset("hold");
    kept.push(await leave(other.pid));
    for (const name of [`cell-git-import-${suffix}`, "cell-git-import-1x", "cell-lease"]) {
      await writeFile(join(root, "containers", name), "");
      kept.push(name);
    }
    await leave(await exitedPid());
    // The running import's own name tells this process's id.
    await leave(kept[0]?.split("-")[3] ?? "");
    await set("rm-fails");
    const gate = new GitImportGate(2);
    await gate.sweep(access());
    expect(await importWith(gate)).toEqual(unavailable);
    await unset("rm-fails");
    await eventually(() => imported(gate));
    await eventually(async () => (await containers()).length === kept.length);
    expect(await containers()).toEqual(kept.sort());
    const listings = (await calls()).filter((call) => call === "ps").length;
    await gate.sweep(access());
    expect((await calls()).filter((call) => call === "ps")).toHaveLength(listings);
  } finally {
    lifetime.abort();
    await importing;
    other.kill();
    await other.exited;
  }
}, 30_000);

// Kills: reading a failed listing as one with no leftovers, so they are never looked for again;
// or failing the start-up that asked for the sweep.
test("a failed listing is logged and tried again by the next sweep", async () => {
  await leave(await exitedPid());
  const gate = new GitImportGate(1);
  await set("ps-fails");
  await gate.sweep(access());
  expect(errors.mock.calls).toEqual([
    ["git import container sweep failed: Podman container listing failed"],
  ]);
  await unset("ps-fails");
  await gate.sweep(access());
  await eventually(async () => (await containers()).length === 0);
}, 30_000);

// Kills: a backend that never sweeps at start-up, or one without git import that lists for it.
test("the backend's start-up probe sweeps leftover import containers when git import is on", async () => {
  for (const gitImport of [true, false]) {
    const state = await harness({ workspaceSync: true, dependencyOptions: { gitImport } });
    try {
      const name = `cell-git-import-${String(await exitedPid())}-${suffix}`;
      await writeFile(
        join(state.root, "podman-hook"),
        `if [ "$5 $7" = 'ps --format' ]; then echo listed >> '${state.root}/listed'; echo '${name}'; exit 0; fi\n`,
      );
      expect(await state.backend.probe()).toMatchObject({ available: true });
      const removed = async (): Promise<boolean> =>
        (await readFile(state.argvLog, "utf8")).split("\n").includes(name);
      if (gitImport) await eventually(removed);
      expect(await removed()).toBe(gitImport);
      expect(await Bun.file(join(state.root, "listed")).exists()).toBe(gitImport);
      // The removal's own check that the container is gone ends before the fake goes away.
      await Bun.sleep(gitImport ? 200 : 0);
    } finally {
      await cleanup(state.root);
    }
  }
}, 30_000);
