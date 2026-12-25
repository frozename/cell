import { runStructuredExec, SyncLeaseInvalid } from "@cell/executor";
import { expect, test } from "bun:test";
import { readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { type CommandRequest, type CommandResult, runPodmanProcess } from "#linux-backend";

import { dependencyHarness, openLease, signal } from "./dependency-fixtures.js";
import { cleanup, limits, rejectionReason } from "./harness.js";

type Fixture = Awaited<ReturnType<typeof dependencyHarness>>;

async function lazyFixture(workspaceHelperScript?: string): Promise<Fixture> {
  return await dependencyHarness({
    ...(workspaceHelperScript === undefined ? {} : { workspaceHelperScript }),
    dependencyOptions: { lazyLeaseContainer: true },
  });
}

async function logged(path: string): Promise<string> {
  return await readFile(path, "utf8").catch(() => "");
}

/** The leading subcommand of every podman call: each call logs `--root R --runroot R` first. */
function calls(argv: string, subcommand: string): number {
  return argv.split("\n--root\n").filter((call) => call.split("\n")[3] === subcommand).length;
}

function directArgs(
  leaseId: string,
  execId: string,
  abort: AbortSignal = signal,
): Parameters<Fixture["backend"]["spawnIn"]>[0] {
  return { leaseId, execId, argv: ["tool"], cwd: ".", env: {}, stdin: null, limits, signal: abort };
}

async function open(
  state: Fixture,
  leaseId: string,
  marks: { count: number } = { count: 0 },
): ReturnType<typeof openLease> {
  return await openLease(state, leaseId, {
    beforeUnitReplacement: (): void => {
      marks.count++;
    },
  });
}

function expectOneFencedCreate(argv: string, marks: { count: number }): void {
  expect(calls(argv, "create")).toBe(1);
  expect(argv.indexOf("\ncreate\n")).toBeLessThan(argv.indexOf("\nstart\n"));
  expect(marks.count).toBe(1);
}

// Kills: letting spawnIn or spawnInStream run Podman exec against a container createLease never
// created, creating without the replacement fence, or starting the new unit twice.
test.each(["spawnIn", "spawnInStream"] as const)(
  "%s as the first operation creates the unit behind the fence",
  async (entry) => {
    const state = await lazyFixture();
    const marks = { count: 0 };
    try {
      const { unit } = await open(state, "first-direct", marks);
      expect(calls(await logged(state.argvLog), "create")).toBe(0);
      const args = directArgs("first-direct", "direct");
      if (entry === "spawnIn") expect((await state.backend.spawnIn(args)).code).toBe(0);
      else await (await state.backend.spawnInStream(args)).exited;
      const argv = await logged(state.argvLog);
      expectOneFencedCreate(argv, marks);
      expect(argv.indexOf("\nstart\n")).toBeLessThan(argv.indexOf("\nexec\n"));
      expect(calls(argv.slice(0, argv.indexOf("\nexec\n")), "start")).toBe(1);
      await unit.cleanup();
    } finally {
      await cleanup(state.root);
    }
  },
);

// Kills: startUnit running Podman start on a container that does not exist, or creating the unit
// and then starting it a second time.
test("startUnit as the first operation creates and starts the unit once", async () => {
  const state = await lazyFixture();
  const marks = { count: 0 };
  try {
    const { unit } = await open(state, "first-start", marks);
    await state.backend.startUnit("first-start");
    const argv = await logged(state.argvLog);
    expectOneFencedCreate(argv, marks);
    expect(calls(argv, "start")).toBe(1);
    await unit.cleanup();
  } finally {
    await cleanup(state.root);
  }
});

// Kills: creating a container for a workspace inspection, which has none to pause, or leaving the
// first exec after it without a container.
test("workspace inspect as the first operation creates nothing and the exec still creates once", async () => {
  const state = await lazyFixture();
  const marks = { count: 0 };
  try {
    const { unit } = await open(state, "first-inspect", marks);
    const applier = unit.workspaceApplier;
    if (applier?.inspect === undefined) throw new Error("missing workspace inspector");
    await applier.inspect(signal);
    expect(calls(await logged(state.argvLog), "create")).toBe(0);
    await state.backend.spawnIn(directArgs("first-inspect", "after"));
    expectOneFencedCreate(await logged(state.argvLog), marks);
    await unit.cleanup();
  } finally {
    await cleanup(state.root);
  }
});

// Kills: a second first use that runs while the first create holds the lease and is refused as
// stopping, or one that creates its own container.
test("concurrent first uses share one create", async () => {
  const state = await lazyFixture();
  const marks = { count: 0 };
  try {
    // A terminal's exec ends without a unit restart, which would end the exec beside it.
    const unit = await state.backend.createLease({
      leaseId: "concurrent",
      kind: "terminal",
      limits,
      workspaceRoot: await state.backend.createWorkspace("concurrent"),
      beforeUnitReplacement: (): void => {
        marks.count++;
      },
    });
    const [handle, direct] = await Promise.all([
      unit.spawn({
        execId: "handle",
        argv: ["tool"],
        cwd: ".",
        env: {},
        stdin: new Blob().stream(),
        signal,
        limits,
      }),
      state.backend.spawnIn(directArgs("concurrent", "direct")),
    ]);
    expect((await handle.exited).rc).toBe(0);
    expect(direct.code).toBe(0);
    expectOneFencedCreate(await logged(state.argvLog), marks);
    await unit.cleanup();
  } finally {
    await cleanup(state.root);
  }
});

// Kills: creating a container for a direct exec that is already cancelled, or launching it when
// the cancel lands during the create.
test("a direct exec cancelled before or during the first create never launches", async () => {
  const state = await lazyFixture();
  try {
    const { unit } = await open(state, "cancelled");
    const early = new AbortController();
    early.abort();
    expect(
      await rejectionReason(state.backend.spawnIn(directArgs("cancelled", "early", early.signal))),
    ).toContain("cancelled before launch");
    expect(calls(await logged(state.argvLog), "create")).toBe(0);
    const late = new AbortController();
    await writeFile(join(state.root, "lease-create-block"), "");
    const pending = rejectionReason(
      state.backend.spawnInStream(directArgs("cancelled", "late", late.signal)),
    );
    const end = Date.now() + 5000;
    while (!(await Bun.file(join(state.root, "lease-create-entered")).exists())) {
      if (Date.now() >= end) throw new Error("fake Podman did not reach create");
      await Bun.sleep(20);
    }
    late.abort();
    await writeFile(join(state.root, "lease-create-release"), "");
    expect(await pending).toContain("cancelled before launch");
    expect(calls(await logged(state.argvLog), "exec")).toBe(0);
    await unit.cleanup();
  } finally {
    await cleanup(state.root);
  }
});

// Kills: a direct exec that skips the suspended or closed refusal and creates a container for a
// lease dependency prepare owns, or for one already released.
test("a direct first exec is refused for a suspended or released lease and creates nothing", async () => {
  const state = await lazyFixture();
  try {
    const { unit, dependencies } = await open(state, "refused");
    await dependencies.suspend();
    expect(await rejectionReason(state.backend.spawnIn(directArgs("refused", "one")))).toContain(
      "suspended",
    );
    await unit.cleanup();
    expect(await rejectionReason(state.backend.spawnIn(directArgs("refused", "two")))).toContain(
      "closed",
    );
    expect(calls(await logged(state.argvLog), "create")).toBe(0);
  } finally {
    await cleanup(state.root);
  }
});

const worker = `/bin/sh -c '
  printf "%s" "$$" > "$1/worker.pid"
  while [ ! -f "$1/stop-worker" ]; do
    printf "." >> "$1/heartbeat"
    /bin/sleep 0.05
  done
' sh "$7" & wait`;

// Kills: reaping a lease whose container is not created yet before cancelling its workspace
// batch, so reap reports success while a workspace helper still runs.
test("reap on an uncreated lease cancels a running workspace helper", async () => {
  const state = await lazyFixture(worker);
  try {
    const { unit, workspace } = await open(state, "reap-batch");
    const applier = unit.workspaceApplier;
    if (applier === undefined) throw new Error("missing workspace applier");
    const applied = applier.removeEntries(["old"], signal).catch((error: unknown) => error);
    const pidFile = join(workspace, "worker.pid");
    const end = Date.now() + 2000;
    while (!(await Bun.file(pidFile).exists())) {
      if (Date.now() >= end) throw new Error("test worker did not start");
      await Bun.sleep(10);
    }
    await state.backend.reap("reap-batch");
    expect(await applied).toBeInstanceOf(SyncLeaseInvalid);
    const heartbeat = join(workspace, "heartbeat");
    const last = await readFile(heartbeat, "utf8");
    await Bun.sleep(150);
    expect(await readFile(heartbeat, "utf8")).toBe(last);
    const argv = await logged(state.argvLog);
    for (const subcommand of ["create", "start", "stop"]) expect(calls(argv, subcommand)).toBe(0);
    await writeFile(join(workspace, "stop-worker"), "");
    await unit.cleanup();
  } finally {
    await cleanup(state.root);
  }
}, 8_000);

function mark(state: Fixture, leaseId: string): Promise<boolean> {
  return Bun.file(join(state.root, "uncreated-leases", `cell-${leaseId}`)).exists();
}

// Kills: releasing the registration of a lease whose first start failed, so the still-active lease
// refuses every later use as closed; keeping the failed container; or restoring the lease without
// its uncreated mark, so a restart reports it missing.
test("a failed first start removes its container and the next first use creates again", async () => {
  const state = await lazyFixture();
  const failStart = join(state.root, "dependency-start-fail");
  try {
    const { unit } = await open(state, "start-retry");
    await writeFile(failStart, "");
    expect(
      await rejectionReason(state.backend.spawnIn(directArgs("start-retry", "one"))),
    ).toContain("Podman start isolation unit");
    const failed = await logged(state.argvLog);
    expect(failed.indexOf("\nstart\n")).toBeLessThan(failed.indexOf("\nrm\n--force\n"));
    expect(calls(failed, "exec")).toBe(0);
    expect(await mark(state, "start-retry")).toBe(true);
    await rm(failStart);
    expect((await state.backend.spawnIn(directArgs("start-retry", "two"))).code).toBe(0);
    expect(calls(await logged(state.argvLog), "create")).toBe(2);
    expect(await mark(state, "start-retry")).toBe(false);
    await unit.cleanup();
  } finally {
    await cleanup(state.root);
  }
});

// Kills: restoring a lease whose failed first start left a container that could not be proven
// removed, so the next first use creates over it instead of the slot being retired.
test("a failed first start whose container removal is unproven retires the lease", async () => {
  const state = await dependencyHarness({
    removeFailure: true,
    dependencyOptions: { lazyLeaseContainer: true },
  });
  try {
    await open(state, "start-retire");
    const failStart = join(state.root, "dependency-start-fail");
    await writeFile(failStart, "");
    expect(
      await rejectionReason(state.backend.spawnIn(directArgs("start-retire", "one"))),
    ).toContain("slot must be retired");
    await rm(failStart);
    expect(
      await rejectionReason(state.backend.spawnIn(directArgs("start-retire", "two"))),
    ).toContain("slot must be retired");
    expect(calls(await logged(state.argvLog), "create")).toBe(1);
  } finally {
    await cleanup(state.root);
  }
});

// Kills: a lazy lease that its first use retired at the backend reaching the lease owner as a plain
// unavailable exec, so the owner keeps the lease and its slot while the backend refuses every exec.
test("an exec whose first use retires a lazy lease asks the owner to retire the slot", async () => {
  const state = await dependencyHarness({
    removeFailure: true,
    dependencyOptions: { lazyLeaseContainer: true },
  });
  try {
    const leaseId = "exec-retire";
    const workspaceRoot = await state.backend.createWorkspace(leaseId);
    const unit = await state.backend.createLease({
      leaseId,
      kind: "terminal",
      limits,
      workspaceRoot,
    });
    await writeFile(join(state.root, "dependency-start-fail"), "");
    const completion = await runStructuredExec({
      unit,
      kind: "terminal",
      limits,
      signal,
      args: {
        execId: "one",
        argv: ["tool"],
        cwd: ".",
        env: {},
        stdin: null,
        timeoutS: 1,
        outputMaxBytes: 16,
      },
      allowedEnv: new Set(),
      isCredentialValue: (): boolean => false,
      stdout: (): void => undefined,
      stderr: (): void => undefined,
    });
    expect(completion).toMatchObject({
      ok: false,
      error: { code: "unavailable" },
      retireSlot: true,
    });
    expect(calls(await logged(state.argvLog), "exec")).toBe(0);
  } finally {
    await cleanup(state.root);
  }
});

const unprovenExit = "slot must be retired: command cleanup could not be proven: test deadline";

// Kills: treating a first create whose process exit could not be proven like an ordinary failure:
// removing its container once and restoring the uncreated lease and its mark, so the next first
// use creates again while that create may still finish, and release removes nothing.
test("a first create whose exit is unproven retires the lease and release still removes it", async () => {
  let failed = false;
  const state = await dependencyHarness({
    dependencyOptions: { lazyLeaseContainer: true },
    internals: {
      run: async (request: CommandRequest): Promise<CommandResult> => {
        const result = await runPodmanProcess(request);
        if (failed || request.argv[5] !== "create") return result;
        failed = true;
        throw new Error(unprovenExit);
      },
    },
  });
  try {
    const { unit } = await open(state, "create-unproven");
    expect(
      await rejectionReason(state.backend.spawnIn(directArgs("create-unproven", "one"))),
    ).toContain(unprovenExit);
    expect(await mark(state, "create-unproven")).toBe(false);
    expect(
      await rejectionReason(state.backend.spawnIn(directArgs("create-unproven", "two"))),
    ).toContain("slot must be retired");
    const before = await logged(state.argvLog);
    expect(calls(before, "create")).toBe(1);
    expect(calls(before, "rm")).toBe(0);
    await unit.cleanup();
    expect(calls(await logged(state.argvLog), "rm")).toBe(1);
  } finally {
    await cleanup(state.root);
  }
});
