import { expect, test } from "bun:test";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import {
  capturedPlacementScript,
  containerId,
  fixture,
  group,
  homeGroup,
  leaf,
  proc,
  rootPid,
  runPlacementShell,
  runPlacementShellWithHome,
  unitCgroup,
} from "./invocation-cgroup-fixture.js";

const initPid = 40;

interface UnitCase {
  /** The sixth argument: whether this write may delegate the unit. */
  readonly delegate?: boolean;
  /** The unit's `cgroup.controllers`. */
  readonly controllers?: string;
  /** The unit's `cgroup.subtree_control` before the writer runs. */
  readonly subtree?: string;
  /** How many times the kernel refuses to enable the controller before it accepts. */
  readonly refusals?: number;
  /** A process that joins the unit when the kernel first refuses. */
  readonly lateMember?: number;
  /** A PID the unit still lists although its process now lives elsewhere. */
  readonly staleMember?: number;
  /** Whether the unit cgroup has a `memory.peak`; a kernel before 5.19 gives it none. */
  readonly peak?: boolean;
}

interface UnitOutcome {
  readonly code: number;
  /** Each PID the writer wrote to a cgroup.procs file, and each controller write, in order. */
  readonly log: string[];
  readonly subtree: string;
  readonly children: string[];
}

/**
 * Runs the placement writer against a temporary /proc and cgroup tree whose unit holds the exec
 * root and the unit's init. A printf override records each write; nothing moves, so the root
 * still reads as a unit member when the writer places it. Pauses between retries return at once.
 */
async function runWriter(options: UnitCase = {}): Promise<UnitOutcome> {
  const script = await capturedPlacementScript();
  const base = await mkdtemp(join(tmpdir(), "cell-delegation-"));
  const unit = `${base}/sys/fs/cgroup${group}`;
  const files = new Map<string, string>();
  proc(files, rootPid, 1);
  proc(files, initPid, 1);
  files.set(`/proc/${String(rootPid)}/task/${String(rootPid)}/children`, "");
  const members = [rootPid, initPid];
  if (options.staleMember !== undefined) {
    proc(files, options.staleMember, 1, "/elsewhere");
    members.push(options.staleMember);
  }
  if (options.lateMember !== undefined) proc(files, options.lateMember, 1);
  try {
    await mkdir(unit, { recursive: true });
    for (const [path, value] of files) {
      await mkdir(dirname(`${base}${path}`), { recursive: true });
      await writeFile(`${base}${path}`, value);
    }
    await writeFile(`${unit}/cgroup.controllers`, `${options.controllers ?? "cpu memory pids"}\n`);
    await writeFile(`${unit}/cgroup.subtree_control`, `${options.subtree ?? ""}\n`);
    if (options.peak !== false) await writeFile(`${unit}/memory.peak`, "0\n");
    await writeFile(`${unit}/cgroup.procs`, members.map((pid) => `${String(pid)}\n`).join(""));
    const shell = `
      base=$1; refusals=$2; late=$3; shift 3
      sleep() { :; }
      printf() {
        case "$1" in
          +memory)
            command printf '%s\\n' "$1" >> "$base/log"
            if [ "$refusals" -gt 0 ]; then
              refusals=$((refusals - 1))
              if [ -n "$late" ]; then command printf '%s\\n' "$late" >> "$unit_path/cgroup.procs"; late=; fi
              return 1
            fi ;;
          %s\\\\n) command printf '%s\\n' "$2" >> "$base/log" ;;
        esac
        command printf "$@"
      }
      ${script.replaceAll("/proc/", `${base}/proc/`).replaceAll("/sys/fs/cgroup", `${base}/sys/fs/cgroup`)}
    `;
    const child = Bun.spawn({
      cmd: [
        "/bin/sh",
        "-c",
        shell,
        "test-delegate",
        base,
        String(options.refusals ?? 0),
        options.lateMember === undefined ? "" : String(options.lateMember),
        `${unit}/${leaf.leafName}`,
        String(rootPid),
        "123",
        "",
        group,
        options.delegate === false ? "" : "1",
      ],
      stderr: "ignore",
    });
    const code = await child.exited;
    const log = await Bun.file(`${base}/log`)
      .text()
      .catch(() => "");
    return {
      code,
      log: log.split("\n").filter((line) => line !== ""),
      subtree: (await Bun.file(`${unit}/cgroup.subtree_control`).text()).trim(),
      children: (await readdir(unit)).filter((name) => !/^(?:cgroup|memory)\./.test(name)).sort(),
    };
  } finally {
    await rm(base, { recursive: true, force: true });
  }
}

const root = String(rootPid);
const init = String(initPid);

// Kills: leaving the unit's own processes in the unit cgroup, where cgroup v2 then refuses to give
// its leaves a memory controller, so no leaf ever has a memory.peak for the host to read.
test("a delegating write moves the unit's processes to its home and enables memory", async () => {
  const outcome = await runWriter();
  expect(outcome).toEqual({
    code: 0,
    log: [root, init, "+memory", root],
    subtree: "+memory",
    children: ["cell-unit", leaf.leafName],
  });
});

// Kills: delegating on every placement write. Two writes that both move the unit's members race:
// one can move a root back out of the leaf another has just placed it in.
test("a write that may not delegate leaves the unit as it is", async () => {
  const outcome = await runWriter({ delegate: false });
  expect(outcome).toEqual({ code: 0, log: [root], subtree: "", children: [leaf.leafName] });
});

// Kills: moving the unit's processes again once its leaves already have the memory controller.
test("a delegating write leaves an already delegated unit as it is", async () => {
  const outcome = await runWriter({ subtree: "memory" });
  expect(outcome).toEqual({ code: 0, log: [root], subtree: "memory", children: [leaf.leafName] });
});

// Kills: emptying the unit cgroup on a host that does not delegate the memory controller to it,
// where no leaf could gain a memory counter from the move.
test("a unit without the memory controller is not restructured", async () => {
  const outcome = await runWriter({ controllers: "cpu pids" });
  expect(outcome).toEqual({ code: 0, log: [root], subtree: "", children: [leaf.leafName] });
});

// Kills: restructuring a unit on a kernel that has the memory controller but no memory.peak (5.14
// to 5.18). No leaf there could report a peak, so the unit would pay for the move, the turn and
// a memory cgroup per invocation and gain nothing.
test("a unit whose cgroup has no memory.peak is not restructured", async () => {
  const outcome = await runWriter({ peak: false });
  expect(outcome).toEqual({ code: 0, log: [root], subtree: "", children: [leaf.leafName] });
});

// Kills: giving up at the first refusal, or retrying the controller write without moving the
// process that joined the unit in between and caused it.
test("a refused controller write is retried after moving the newcomer", async () => {
  const outcome = await runWriter({ refusals: 1, lateMember: 41 });
  expect(outcome.log).toEqual([root, init, "+memory", root, init, "41", "+memory", root]);
  expect(outcome).toMatchObject({ code: 0, subtree: "+memory" });
});

// Kills: failing the placement because the unit could not be delegated, or retrying without a
// bound. The invocation still runs in its own leaf; only its memory reading is unavailable.
test("a unit that never accepts the controller is still placed, after a bounded retry", async () => {
  const outcome = await runWriter({ refusals: 1_000 });
  expect(outcome.code).toBe(0);
  expect(outcome.log.filter((entry) => entry === "+memory")).toHaveLength(50);
  expect(outcome.log.at(-1)).toBe(root);
  expect(outcome.children).toEqual(["cell-unit", leaf.leafName]);
});

// Kills: moving a PID the unit listed a moment ago without checking that its process is still a
// unit member, which would pull a process that reused the PID into the unit.
test("a listed PID whose process is no longer in the unit is not moved", async () => {
  const outcome = await runWriter({ staleMember: 41 });
  expect(outcome.log).toEqual([root, init, "+memory", root]);
  expect(outcome.code).toBe(0);
});

// Kills: refusing a root or helper that the delegation moved to the unit's home, which would fail
// every placement after the first one in a unit.
test.each([
  ["a root and its helper in the home", { rootGroup: homeGroup, helperGroup: homeGroup }],
  ["a root in the home whose helper is still in the unit", { rootGroup: homeGroup }],
  ["a helper in the home whose root is still in the unit", { helperGroup: homeGroup }],
] as const)("the writer places %s", async (_name, options) => {
  const result = await runPlacementShell(await capturedPlacementScript(), "normal", options);
  expect(result).toEqual({ code: 0, writes: "31\n32\n" });
});

// Kills: restoring a reused PID to the unit cgroup itself, which a delegated unit refuses, so the
// foreign process would stay in the invocation's leaf and die with it.
test("the writer restores a reused PID to the home it was taken from", async () => {
  const script = await capturedPlacementScript();
  const result = await runPlacementShellWithHome(script, "reuse", { rootGroup: homeGroup });
  expect(result.writes).toBe("31\n31\n");
  expect(result.home).toBe("31\n");
  expect(result.code).not.toBe(0);
});

// Kills: taking the home of a delegated unit for the unit itself, so the next leaves would be
// created inside the home, a cgroup that holds processes and can give them no memory controller.
test("a unit whose init has moved to its home still resolves to the unit cgroup", async () => {
  const { boundary, files } = fixture();
  proc(files, rootPid, 1, homeGroup);
  expect(await boundary.resolveUnitCgroup(rootPid, containerId)).toEqual(unitCgroup);
});
