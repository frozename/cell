import { expect, test } from "bun:test";
import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

import {
  type CommandRequest,
  type CommandResult,
  runPodmanProcess,
  SCRATCH_CHECK_NAME,
  type StreamingCommandResult,
} from "#linux-backend";

import {
  argumentLogged,
  cleanup,
  failure,
  FAKE_LOG_TEST_TIMEOUT_MS,
  FAKE_LOG_WAIT_MS,
  harness,
  limits,
  rejectionReason,
  SLEEP_LONG_ENTERED,
  SLEEP_LONG_RELEASE,
} from "./harness.js";

const leaseId = "exec-release";
const args = {
  leaseId,
  execId: "invocation",
  argv: ["tool"] as const,
  cwd: ".",
  env: { CI: "1" },
  stdin: null,
  limits,
  signal: new AbortController().signal,
};

function holdCommand(
  matches: (argv: readonly string[]) => boolean,
  holdResult = false,
): {
  readonly entered: Promise<void>;
  readonly resume: () => void;
  readonly run: (request: CommandRequest) => Promise<CommandResult>;
} {
  const entered = Promise.withResolvers<undefined>();
  const gate = Promise.withResolvers<undefined>();
  let held = false;
  return {
    entered: entered.promise,
    resume: (): void => {
      gate.resolve(undefined);
    },
    run: async (request): Promise<CommandResult> => {
      if (held || !matches(request.argv)) return await runPodmanProcess(request);
      held = true;
      const result = holdResult ? await runPodmanProcess(request) : undefined;
      entered.resolve(undefined);
      await gate.promise;
      return result ?? (await runPodmanProcess(request));
    },
  };
}

/**
 * Waits for a held command to be reached, bounded like a wait on a fake Podman log, and fails
 * naming `what`, so a command that never runs fails inside the test, not as a bare runner timeout.
 */
async function reached(entered: Promise<void>, what: string): Promise<void> {
  const expired = Promise.withResolvers<never>();
  const timer = setTimeout(() => {
    expired.reject(new Error(`${what} was never reached`));
  }, FAKE_LOG_WAIT_MS);
  try {
    await Promise.race([entered, expired.promise]);
  } finally {
    clearTimeout(timer);
  }
}

type State = Awaited<ReturnType<typeof harness>>;
type Backend = State["backend"];

async function open(
  { backend, root }: State,
  kind: "terminal" | "check" = "terminal",
): Promise<Awaited<ReturnType<Backend["createLease"]>>> {
  const workspaceRoot = join(root, "workspaces", leaseId);
  await mkdir(workspaceRoot, { recursive: true });
  return await backend.createLease({ leaseId, kind, limits, workspaceRoot });
}

// Kills: preparation accepts an unknown lease and issues a workload exec.
test("does not prepare an exec for an unknown lease", async () => {
  const state = await harness();
  try {
    expect(await rejectionReason(state.backend.spawnIn(args))).toContain("closed");
    expect(await Bun.file(state.argvLog).exists()).toBe(false);
  } finally {
    await cleanup(state.root);
  }
});

// Kills: direct preparation does not honor the lease's release and cancellation fence.
test.each([
  ["spawnIn", "releaseUnit"],
  ["spawnInStream", "killUnit"],
] as const)("%s refuses a pending launch during %s", async (spawn, release) => {
  const held = holdCommand((argv) => argv.at(-1) === SCRATCH_CHECK_NAME, true);
  const state = await harness({ internals: { run: held.run } });
  let pending: Promise<string> | undefined;
  try {
    await open(state);
    await held.entered;
    pending = rejectionReason(state.backend[spawn](args));
    await state.backend[release](leaseId);
    await open(state);
    held.resume();
    expect(await pending).toContain("cancelled before launch");
    expect(await readFile(state.argvLog, "utf8")).not.toContain("\nexec\n");
    expect((await state.backend.spawnIn(args)).code).toBe(0);
  } finally {
    held.resume();
    await pending;
    await cleanup(state.root);
  }
});

// Kills: lease-handle spawn relies only on the handle's closed flag after direct release.
test("direct release also cancels a lease handle's pending launch", async () => {
  const held = holdCommand((argv) => argv.at(-1) === SCRATCH_CHECK_NAME, true);
  const state = await harness({ internals: { run: held.run } });
  let pending: Promise<string> | undefined;
  try {
    const unit = await open(state);
    await held.entered;
    pending = rejectionReason(unit.spawn({ ...args, stdin: new ReadableStream<Uint8Array>() }));
    await state.backend.releaseUnit(leaseId);
    held.resume();
    expect(await pending).toContain("cancelled before launch");
    expect(await readFile(state.argvLog, "utf8")).not.toContain("\nexec\n");
  } finally {
    held.resume();
    await pending;
    await cleanup(state.root);
  }
});

// Kills: a launch prepared before an unrelated invocation stop can start while teardown is busy.
test.each(["spawnIn", "spawnInStream"] as const)(
  "%s rechecks lease availability at launch",
  async (spawn) => {
    const kill = holdCommand((argv) => argv.some((arg) => arg.includes("cgroup.kill")));
    const state = await harness({ internals: { run: kill.run } });
    let pending: Promise<string> | undefined;
    let stopping: Promise<string> | undefined;
    try {
      await open(state);
      await state.backend.spawnIn({ ...args, execId: "first" });
      // Preparation yields after registration, letting an unrelated stop acquire teardown.
      pending = rejectionReason(state.backend[spawn](args));
      stopping = rejectionReason(state.backend.stopInvocation(leaseId, "first"));
      await kill.entered;
      expect(await pending).toContain("stopping or closed");
      expect((await readFile(state.argvLog, "utf8")).match(/\nexec\n/g)).toHaveLength(1);
      kill.resume();
      expect(await stopping).toBe("resolved");
      expect((await state.backend.spawnIn(args)).code).toBe(0);
    } finally {
      kill.resume();
      await Promise.all([pending, stopping]);
      await cleanup(state.root);
    }
  },
);

// Kills: an exec can register while teardown owns the lease.
test.each(["releaseUnit", "reap"] as const)(
  "refuses new preparations during %s",
  async (teardown) => {
    const command = teardown === "releaseUnit" ? "rm" : "stop";
    const held = holdCommand((argv) => argv[5] === command);
    const state = await harness({ internals: { run: held.run } });
    let removing: Promise<void> | undefined;
    try {
      await open(state);
      removing = state.backend[teardown](leaseId);
      await held.entered;
      const spawn = rejectionReason(state.backend.spawnIn(args));
      held.resume();
      expect(await spawn).toContain("stopping or closed");
      await removing;
      expect(await readFile(state.argvLog, "utf8")).not.toContain("\nexec\n");
    } finally {
      held.resume();
      await removing;
      await cleanup(state.root);
    }
  },
);

// Kills: a lease handle addresses a replacement's invocation by lease id and exec id alone.
test("a targeted stop only applies to the originating lease generation", async () => {
  const state = await harness();
  try {
    const first = await open(state, "check");
    await state.backend.spawnIn(args);
    await state.backend.releaseUnit(leaseId);
    await open(state, "check");
    await state.backend.spawnIn(args);
    const before = await readFile(state.argvLog, "utf8");
    await first.kill(args.execId);
    expect(await readFile(state.argvLog, "utf8")).toBe(before);
    expect(
      await rejectionReason(first.spawn({ ...args, stdin: new ReadableStream<Uint8Array>() })),
    ).toContain("stopping or closed");
  } finally {
    await cleanup(state.root);
  }
});

// Kills: an old execution failure marks its replacement as retired.
test("late direct execution failure does not retire the replacement lease", async () => {
  const held = holdCommand((argv) => argv.includes("setsid"), true);
  const state = await harness({
    internals: {
      run: async (request): Promise<CommandResult> => {
        const result = await held.run(request);
        if (request.argv.includes("first-tool"))
          throw new Error("slot must be retired: test failure");
        return result;
      },
    },
  });
  let exited: Promise<string> | undefined;
  try {
    await open(state);
    exited = rejectionReason(state.backend.spawnIn({ ...args, argv: ["first-tool"] }));
    await held.entered;
    await state.backend.releaseUnit(leaseId);
    await open(state);
    held.resume();
    expect(await exited).toContain("test failure");
    expect((await state.backend.spawnIn(args)).code).toBe(0);
  } finally {
    held.resume();
    await exited;
    await cleanup(state.root);
  }
});

// Kills: a direct invocation's exit cleanup reaps a lease other than the one that launched it.
test(
  "late direct exit cleanup leaves the replacement lease running",
  async () => {
    const state = await harness({ sleepLongGate: true });
    const resume = join(state.root, SLEEP_LONG_RELEASE);
    let exited: Promise<unknown> | undefined;
    try {
      await open(state, "check");
      const child = await state.backend.spawnInStream({
        ...args,
        argv: ["sleep-long"],
        limits: { ...limits, timeoutS: 30 },
      });
      exited = Promise.all([
        new Response(child.stdout).arrayBuffer(),
        new Response(child.stderr).arrayBuffer(),
        child.exited,
      ]);
      await argumentLogged(state.argvLog, SLEEP_LONG_ENTERED);
      await state.backend.releaseUnit(leaseId);
      await open(state, "check");
      await writeFile(resume, "");
      expect(await rejectionReason(exited)).toBe("resolved");
      expect(await readFile(state.argvLog, "utf8")).not.toContain("\nstop\n");
      expect((await state.backend.spawnIn(args)).code).toBe(0);
    } finally {
      await writeFile(resume, "");
      await exited;
      await cleanup(state.root);
    }
  },
  FAKE_LOG_TEST_TIMEOUT_MS,
);

// Kills: admitting another create while teardown owns the lease id.
test("same-id create is refused during release and can be retried", async () => {
  const held = holdCommand((argv) => argv[5] === "rm");
  const state = await harness({ internals: { run: held.run } });
  let removing: Promise<void> | undefined;
  try {
    await open(state);
    removing = state.backend.releaseUnit(leaseId);
    await held.entered;
    const before = await readFile(state.argvLog, "utf8");
    expect(await rejectionReason(open(state))).toContain("stopping or closed");
    expect(await readFile(state.argvLog, "utf8")).toBe(before);
    held.resume();
    await removing;
    await open(state);
    expect((await state.backend.spawnIn(args)).code).toBe(0);
  } finally {
    held.resume();
    await removing;
    await cleanup(state.root);
  }
});

// Kills: treating an ordinary same-id create as a dependency replacement.
test("only the existing handle owns an unreleased lease", async () => {
  const state = await harness();
  try {
    await open(state);
    const before = await readFile(state.argvLog, "utf8");
    expect(await rejectionReason(open(state))).toContain("name conflict");
    expect(await readFile(state.argvLog, "utf8")).toBe(before);
  } finally {
    await cleanup(state.root);
  }
});

// Kills: omitting release when the post-start availability check refuses the lease.
test("a lease refused after start is released", async () => {
  const held = holdCommand((argv) => argv[5] === "stop");
  let duringStart: (() => void) | undefined;
  const state = await harness({
    internals: {
      run: async (request): Promise<CommandResult> => {
        if (request.argv.at(-1) === SCRATCH_CHECK_NAME) duringStart?.();
        return await held.run(request);
      },
    },
  });
  let reaping: Promise<void> | undefined;
  let opened: Promise<string> | undefined;
  try {
    duringStart = (): void => {
      duringStart = undefined;
      reaping = state.backend.reap(leaseId);
    };
    opened = rejectionReason(open(state));
    await held.entered;
    await Bun.sleep(0);
    held.resume();
    expect(await opened).toContain("stopping or closed");
    expect(await readFile(state.argvLog, "utf8")).toContain("rm\n--force\n--volumes\n");
    await open(state);
  } finally {
    held.resume();
    await Promise.all([opened, reaping]);
    await cleanup(state.root);
  }
});

// Kills: writing exec env before checking cancellation, or retaining a cancelled invocation id.
test.each(["reap", "stopInvocation"] as const)(
  "%s cancels a pending launch without writing env or reserving its id",
  async (stop) => {
    const held = holdCommand((argv) => argv.at(-1) === SCRATCH_CHECK_NAME, true);
    const state = await harness({ internals: { run: held.run } });
    let pending: Promise<string> | undefined;
    try {
      await open(state);
      await held.entered;
      pending = rejectionReason(state.backend.spawnIn(args));
      if (stop === "reap") await state.backend.reap(leaseId);
      else await state.backend.stopInvocation(leaseId, args.execId);
      held.resume();
      expect(await pending).toContain("cancelled before launch");
      const execEnv = join(state.root, "exec-env");
      expect(await failure(readdir(execEnv))).toMatchObject({ code: "ENOENT" });
      expect(await rejectionReason(state.backend.stopInvocation(leaseId, args.execId))).toContain(
        "unknown exec id",
      );
      expect((await state.backend.spawnIn(args)).code).toBe(0);
      expect(await readdir(execEnv)).toEqual([]);
    } finally {
      held.resume();
      await pending;
      await cleanup(state.root);
    }
  },
);

// Kills: discovery that finishes after release can place a root for the superseded generation.
test("outstanding placement cannot cross lease generations", async () => {
  const inspect = holdCommand((argv) => argv.includes("{{.Id}} {{.State.Pid}}"));
  const state = await harness({ internals: { run: inspect.run } });
  let old: Promise<string> | undefined;
  try {
    await open(state);
    old = rejectionReason(state.backend.spawnIn(args));
    await inspect.entered;
    await state.backend.releaseUnit(leaseId);
    await open(state);
    inspect.resume();
    expect(await old).toContain("invocation placement unavailable");
    expect(await readFile(state.argvLog, "utf8")).not.toContain('> "$leaf/cgroup.procs"');
    expect((await state.backend.spawnIn(args)).code).toBe(0);
  } finally {
    inspect.resume();
    await old;
    await cleanup(state.root);
  }
});

async function drained(child: Promise<StreamingCommandResult>): Promise<void> {
  const { stdout, stderr, exited } = await child;
  await Promise.all([
    new Response(stdout).arrayBuffer(),
    new Response(stderr).arrayBuffer(),
    exited,
  ]);
}

// Kills: failing a launched exec as a placement failure when its own caller's abort cancelled
// discovery, or returning before the stop of its unplaced invocation is proven.
test.each(["spawnIn", "spawnInStream"] as const)(
  "%s returns the interrupted result when its abort cancels placement discovery",
  async (spawn) => {
    const inspect = holdCommand((argv) => argv.includes("{{.Id}} {{.State.Pid}}"));
    const stop = holdCommand((argv) => argv[5] === "stop");
    const state = await harness({
      internals: {
        run: (request) => (request.argv[5] === "stop" ? stop.run(request) : inspect.run(request)),
      },
    });
    const abort = new AbortController();
    let aborted: Promise<string> | undefined;
    try {
      await open(state);
      const request = { ...args, limits: { ...limits, timeoutS: 30 }, signal: abort.signal };
      let settled = false;
      aborted = rejectionReason(
        spawn === "spawnIn"
          ? state.backend.spawnIn(request)
          : drained(state.backend.spawnInStream(request)),
      ).finally(() => {
        settled = true;
      });
      await reached(inspect.entered, "the placement's unit inspect");
      abort.abort();
      // Without a placed leaf the stop cannot be targeted, so it is proven by a unit restart.
      await reached(stop.entered, "the unit restart's stop");
      await Bun.sleep(40);
      expect(settled).toBe(false);
      stop.resume();
      expect(await aborted).toBe("resolved");
      const argv = await readFile(state.argvLog, "utf8");
      expect(argv).not.toContain('> "$leaf/cgroup.procs"');
      expect(argv).toContain("\nstop\n");
      expect((await state.backend.spawnIn({ ...args, execId: "after-abort" })).code).toBe(0);
    } finally {
      abort.abort();
      inspect.resume();
      stop.resume();
      await aborted;
      await cleanup(state.root);
    }
  },
  FAKE_LOG_TEST_TIMEOUT_MS,
);

// Kills: recording a placement failure as the abort's only when the abort cancelled discovery,
// which fails an exec with `invocation placement unavailable` when its caller aborted during the
// placement write and the write then failed, instead of returning the interrupted result, or
// returning it before the unit restart has proven the stop.
test.each(["spawnIn", "spawnInStream"] as const)(
  "%s returns the interrupted result when its placement write fails after its abort",
  async (spawn) => {
    const write = holdCommand((argv) => argv.some((arg) => arg.includes('> "$leaf/cgroup.procs"')));
    const stop = holdCommand((argv) => argv[5] === "stop");
    const state = await harness({
      internals: {
        run: (request) => (request.argv[5] === "stop" ? stop.run(request) : write.run(request)),
      },
    });
    // While this file exists the fixture's placement write exits 1 before it moves the root.
    const failPlacement = join(state.root, "fail-placement");
    const abort = new AbortController();
    let aborted: Promise<string> | undefined;
    try {
      await open(state);
      const request = { ...args, limits: { ...limits, timeoutS: 30 }, signal: abort.signal };
      let settled = false;
      aborted = rejectionReason(
        spawn === "spawnIn"
          ? state.backend.spawnIn(request)
          : drained(state.backend.spawnInStream(request)),
      ).finally(() => {
        settled = true;
      });
      await reached(write.entered, "the placement write");
      abort.abort();
      await writeFile(failPlacement, "");
      write.resume();
      // The failed write leaves no proven leaf, so the stop is proven by a unit restart.
      await reached(stop.entered, "the unit restart's stop");
      await Bun.sleep(40);
      expect(settled).toBe(false);
      stop.resume();
      expect(await aborted).toBe("resolved");
      expect(await readFile(state.argvLog, "utf8")).toContain("\nstop\n");
      await rm(failPlacement);
      expect((await state.backend.spawnIn({ ...args, execId: "after-abort" })).code).toBe(0);
    } finally {
      abort.abort();
      write.resume();
      stop.resume();
      await aborted;
      await cleanup(state.root);
    }
  },
  FAKE_LOG_TEST_TIMEOUT_MS,
);

// Kills: failed targeted proof releases the lease before whole-unit recovery and scratch verification settle.
test("does not admit a launch during invocation recovery", async () => {
  const start = holdCommand((argv) => argv[5] === "start" && recovering, true);
  const proof = holdCommand((argv) => argv.at(-1) === SCRATCH_CHECK_NAME && recovering, true);
  let recovering = false;
  const state = await harness({
    cleanupToolMissing: true,
    internals: {
      run: (request): Promise<CommandResult> =>
        request.argv.at(-1) === SCRATCH_CHECK_NAME ? proof.run(request) : start.run(request),
    },
  });
  let stopping: Promise<string> | undefined;
  try {
    await open(state);
    await state.backend.spawnIn(args);
    recovering = true;
    stopping = rejectionReason(state.backend.stopInvocation(leaseId, args.execId));
    await start.entered;
    expect(
      await rejectionReason(state.backend.spawnIn({ ...args, execId: "during-start" })),
    ).toContain("stopping or closed");
    start.resume();
    await proof.entered;
    expect(
      await rejectionReason(state.backend.spawnIn({ ...args, execId: "during-proof" })),
    ).toContain("stopping or closed");
    proof.resume();
    expect(await stopping).toBe("resolved");
    expect(await rejectionReason(state.backend.spawnIn(args))).toContain("duplicate exec id");
    expect((await state.backend.spawnIn({ ...args, execId: "after-recovery" })).code).toBe(0);
  } finally {
    start.resume();
    proof.resume();
    await stopping;
    await cleanup(state.root);
  }
});

// Kills: releasing exec admission onto the old scratch proof after whole-unit reap.
test(
  "an exec after whole-unit reap waits for the new scratch proof",
  async () => {
    let reaping = false;
    const proof = holdCommand((argv) => reaping && argv.at(-1) === SCRATCH_CHECK_NAME, true);
    const stop = holdCommand((argv) => argv[5] === "stop");
    const state = await harness({
      internals: {
        run: (request) => (request.argv[5] === "stop" ? stop.run(request) : proof.run(request)),
      },
    });
    let reap: Promise<void> | undefined;
    let pending: Promise<CommandResult> | undefined;
    try {
      await open(state, "check");
      await argumentLogged(state.scratchLog, SCRATCH_CHECK_NAME);
      reaping = true;
      reap = state.backend.reap(leaseId);
      await stop.entered;
      expect(await rejectionReason(state.backend.spawnIn(args))).toContain("stopping or closed");
      stop.resume();
      await reap;
      await proof.entered;
      let settled = false;
      pending = state.backend.spawnIn(args).finally(() => {
        settled = true;
      });
      await Bun.sleep(40);
      expect(settled).toBe(false);
      expect(await readFile(state.argvLog, "utf8")).not.toContain("\nexec\n");
      proof.resume();
      expect((await pending).code).toBe(0);
    } finally {
      stop.resume();
      proof.resume();
      await reap;
      await pending;
      await cleanup(state.root);
    }
  },
  FAKE_LOG_TEST_TIMEOUT_MS,
);

// Kills: admitting workspace sync on client exit without normal completion or a proven stop.
test("workspace sync waits for proof after an interrupted Podman client", async () => {
  const held = holdCommand((argv) => argv.includes("setsid"));
  const state = await harness({
    workspaceSync: true,
    internals: {
      run: async (request): Promise<CommandResult> => {
        const result = await held.run(request);
        return request.argv.includes("normal-tool") || !request.argv.includes("setsid")
          ? result
          : { ...result, code: 137 };
      },
    },
  });
  let pending: Promise<CommandResult> | undefined;
  try {
    const unit = await open(state);
    const applier = unit.workspaceApplier;
    if (applier === undefined) throw new Error("expected a workspace applier");
    const sync = (): Promise<void> => applier.removeEntries(["old"]);
    pending = state.backend.spawnIn(args);
    await held.entered;
    expect(await rejectionReason(sync())).toContain("invocation is running");
    held.resume();
    expect((await pending).code).toBe(137);
    expect(await rejectionReason(sync())).toContain("invocation is running");
    if (applier.inspect === undefined) throw new Error("expected workspace inspection");
    expect(await rejectionReason(applier.inspect(args.signal))).toContain("stop is unproven");
    await unit.kill(args.execId);
    expect(await rejectionReason(sync())).toBe("resolved");
    expect(
      (await state.backend.spawnIn({ ...args, execId: "background", argv: ["normal-tool"] })).code,
    ).toBe(0);
    expect(await readdir(join(state.root, "invocation-leaves"))).toHaveLength(1);
    expect(await rejectionReason(sync())).toBe("resolved");

    await writeFile(join(state.root, "empty-on-exit"), "");
    expect((await state.backend.spawnIn({ ...args, execId: "empty" })).code).toBe(137);
    expect(await rejectionReason(sync())).toBe("resolved");
  } finally {
    held.resume();
    await pending;
    await cleanup(state.root);
  }
});

// Kills: ignoring input counts or UTF-8 byte totals before creating an exec env file.
test("rejects oversized direct exec arguments, environment and inline stdin before launch", async () => {
  const state = await harness();
  try {
    await open(state);
    const large = "é".repeat(8 * 1024 * 1024);
    const cases = [
      [{ argv: ["tool", ...Array<string>(65_536).fill("x")] }, "argv count"],
      [{ argv: [large, "x"] }, "argv bytes"],
      [
        {
          env: Object.fromEntries(Array.from({ length: 65_537 }, (_, i) => [`V${String(i)}`, ""])),
        },
        "environment count",
      ],
      [{ env: { CI: large } }, "environment bytes"],
      [{ stdin: new Uint8Array(16 * 1024 * 1024 + 1) }, "stdin bytes"],
    ] as const;
    for (const [patch, message] of cases)
      expect(await rejectionReason(state.backend.spawnIn({ ...args, ...patch }))).toContain(
        message,
      );
    expect(await failure(readdir(join(state.root, "exec-env")))).toMatchObject({ code: "ENOENT" });
    expect(await readFile(state.argvLog, "utf8")).not.toContain("\nexec\n");
  } finally {
    await cleanup(state.root);
  }
});

// Kills: refusing input at exactly a bound, or counting argv or environment entries without their
// terminator and separator bytes.
test("admits direct exec input at exactly its bounds and refuses one more", async () => {
  const names = Array.from({ length: 65_536 }, (_, i) => `V${String(i)}`);
  // Without the invocation gate, so only the input bounds stand between the request and the exec.
  const state = await harness({
    envAllowlist: ["CI", ...names],
    internals: { invocationGateSupported: false },
  });
  try {
    await open(state);
    const mib16 = 16 * 1024 * 1024;
    const run = async (patch: object, execId: string): Promise<string> =>
      await rejectionReason(state.backend.spawnIn({ ...args, execId, ...patch }));
    const entries = (count: number): Record<string, string> =>
      Object.fromEntries(names.slice(0, count).map((name) => [name, ""]));
    expect(await run({ argv: Array<string>(65_536).fill("x") }, "argv-count")).toBe("resolved");
    expect(await run({ env: entries(65_536) }, "env-count")).toBe("resolved");
    expect(await run({ env: { CI: "a".repeat(mib16 - 4) } }, "env-bytes")).toBe("resolved");
    expect(await run({ stdin: new Uint8Array(mib16) }, "stdin-bytes")).toBe("resolved");
    // The host's own argument limit is lower, so only the bound's verdict is checked here.
    expect(await run({ argv: ["tool", "a".repeat(mib16 - 6)] }, "argv-bytes")).not.toContain(
      "argv bytes",
    );
    expect(await run({ argv: ["tool", "a".repeat(mib16 - 5)] }, "argv-over")).toContain(
      "argv bytes",
    );
    expect(await run({ env: { CI: "a".repeat(mib16 - 3) } }, "env-over")).toContain(
      "environment bytes",
    );
  } finally {
    await cleanup(state.root);
  }
});

// Kills: writing the caller's environment object after validation instead of the validated copy.
test("the env file holds the environment as it was validated", async () => {
  const state = await harness();
  try {
    await open(state);
    const env: Record<string, string> = { CI: "1" };
    const pending = state.backend.spawnIn({ ...args, execId: "snapshot", env });
    env.CI = "1\nPATH=/elsewhere";
    expect(await rejectionReason(pending)).toBe("resolved");
    expect(await readFile(state.envFileLog, "utf8")).toBe("CI=1\n");
  } finally {
    await cleanup(state.root);
  }
});

// Kills: treating early client exit without a cgroup boundary as proof of workspace exclusivity.
test("workspace sync waits for whole-unit recovery after early client exit", async () => {
  const stopped = holdCommand((argv) => argv[5] === "stop");
  const state = await harness({
    workspaceSync: true,
    internals: {
      invocationGateSupported: false,
      run: async (request): Promise<CommandResult> => {
        const result = await stopped.run(request);
        return request.argv.includes("setsid") ? { ...result, code: 137 } : result;
      },
    },
  });
  let recovery: Promise<string> | undefined;
  try {
    const unit = await open(state);
    const applier = unit.workspaceApplier;
    if (applier === undefined) throw new Error("expected a workspace applier");
    const sync = (): Promise<void> => applier.removeEntries(["old"]);
    expect((await state.backend.spawnIn(args)).code).toBe(137);
    expect(await rejectionReason(sync())).toContain("stop is unproven");
    recovery = rejectionReason(unit.kill(args.execId));
    await stopped.entered;
    expect(await rejectionReason(sync())).toContain("stopping or closed");
    stopped.resume();
    expect(await recovery).toBe("resolved");
    expect(await rejectionReason(sync())).toBe("resolved");
  } finally {
    stopped.resume();
    await recovery;
    await cleanup(state.root);
  }
});
