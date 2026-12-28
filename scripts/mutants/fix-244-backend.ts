import type { MutantSet } from "./types.js";

const BACKEND = "packages/backends/src/linux/backend.ts";
// #257 moved the eager create and start of #244 here from backend.ts.
const FIRST_USE = "packages/backends/src/linux/first-use.ts";
// The settling of a discarded workspace's binding was moved here from backend.ts.
const SLOT_BINDINGS = "packages/backends/src/linux/workspace-slot-bindings.ts";
const PROCESS = "packages/backends/src/linux/process.ts";
const PROBE = "packages/backends/src/linux/probe.ts";
const EXECUTION = "packages/backends/src/linux/execution.ts";
const WRAPPER = "packages/backends/src/linux/exec-wrapper.ts";

const BACKEND_TESTS = [
  "packages/backends/test/linux/backend.test.ts",
  "packages/backends/test/linux/create-lease.test.ts",
  "packages/backends/test/linux/exec-release.test.ts",
  "packages/backends/test/linux/invocation.test.ts",
  "packages/backends/test/linux/probe.test.ts",
  "packages/backends/test/linux/streaming-invocation.test.ts",
  "packages/backends/test/linux/workspace-slots.test.ts",
  "packages/backends/test/linux/slot-quota.test.ts",
  "packages/backends/test/linux/disk-quota.test.ts",
  "packages/backends/test/linux/lease-generation.test.ts",
  "packages/backends/test/linux/cgroup-parent.test.ts",
];
const PROCESS_TESTS = [
  "packages/backends/test/process-metrics.test.ts",
  "packages/backends/test/linux/invocation.test.ts",
  "packages/backends/test/linux/streaming-invocation.test.ts",
  "packages/backends/test/linux/exec-release.test.ts",
  "packages/backends/test/linux/invocation-cgroup.test.ts",
];
const PROBE_TESTS = [
  "packages/backends/test/linux/probe.test.ts",
  "packages/backends/test/linux/backend.test.ts",
  "packages/backends/test/linux/invocation.test.ts",
];
const EXECUTION_TESTS = [
  "packages/backends/test/linux/exec-argv.test.ts",
  "packages/backends/test/linux/invocation.test.ts",
  "packages/backends/test/linux/backend.test.ts",
  "packages/backends/test/linux/exec-release.test.ts",
];
const WRAPPER_TESTS = [
  "packages/backends/test/exec-wrapper-descriptors.test.ts",
  "packages/backends/test/process-metrics.test.ts",
  "packages/backends/test/linux/adversarial-shell-syntax.test.ts",
];

export const fix244Backend: MutantSet = {
  fix: "#244",
  commit: "1349e2fec5ce3ae6ff67b98a40c7b5dea3100231",
  mutants: [
    {
      id: "244-401",
      file: BACKEND,
      find: "    this.lifecycle.invocationGateSupported = internals.invocationGateSupported ?? false;",
      replace:
        "    this.lifecycle.invocationGateSupported = internals.invocationGateSupported ?? true;",
      change: "assume the invocation gate before any probe",
      tests: BACKEND_TESTS,
    },
    {
      id: "244-402",
      file: BACKEND,
      find: "        this.lifecycle.invocationGateSupported = outcome.unavailable === undefined;",
      replace: "        this.lifecycle.invocationGateSupported = true;",
      change: "enable the invocation gate when its probe failed",
      tests: BACKEND_TESTS,
    },
    {
      id: "244-403",
      file: BACKEND,
      find: "        this.lifecycle.invocationGateSupported = outcome.unavailable === undefined;",
      replace: "        this.lifecycle.invocationGateSupported = false;",
      change: "never enable the invocation gate after a passing probe",
      tests: BACKEND_TESTS,
    },
    {
      id: "244-404",
      file: BACKEND,
      find: "    this.validateUnit(args);\n    this.lifecycle.assertCanCreate(leaseId);\n    const workspace",
      replace: "    this.validateUnit(args);\n    const workspace",
      change: "confine a workspace for a lease that cannot be created",
      tests: BACKEND_TESTS,
    },
    {
      id: "244-405",
      file: FIRST_USE,
      find: "      this.lifecycle.assertExecutionOpen(leaseId, generation);\n      await this.lifecycle.start(leaseId);",
      replace: "      await this.lifecycle.start(leaseId);",
      change: "start a lease released while it was created",
      tests: BACKEND_TESTS,
    },
    {
      id: "244-406",
      file: FIRST_USE,
      find: "      await this.lifecycle.start(leaseId);\n      this.lifecycle.assertExecutionOpen(leaseId, generation);\n",
      replace: "      await this.lifecycle.start(leaseId);\n",
      change: "hand out a lease released while it started",
      tests: BACKEND_TESTS,
    },
    {
      id: "244-407",
      file: FIRST_USE,
      find: "      if (this.lifecycle.isCurrentGeneration(leaseId, generation))\n        await this.releaseFailedStart(leaseId, error);",
      replace: "      await this.releaseFailedStart(leaseId, error);",
      change: "release a replacement lease after an old start failed",
      tests: BACKEND_TESTS,
    },
    {
      id: "244-408",
      file: BACKEND,
      find: "        if (this.lifecycle.isCurrentGeneration(leaseId, generation))\n          await this.releaseUnit(leaseId);",
      replace: "        await this.releaseUnit(leaseId);",
      change: "release a replacement lease through an old handle",
      tests: BACKEND_TESTS,
    },
    {
      id: "244-409",
      file: BACKEND,
      find: "    this.validateUnit(args);\n    this.lifecycle.assertCanCreate(args.leaseId);\n    const budget",
      replace: "    this.validateUnit(args);\n    const budget",
      change: "bind a slot for a unit that cannot be created",
      tests: BACKEND_TESTS,
    },
    {
      id: "244-410",
      file: BACKEND,
      find: "    } catch (error) {\n      await this.lifecycle.discardWorkspace(args.leaseId, workspace);\n      throw error;",
      replace: "    } catch (error) {\n      throw error;",
      change: "leave the workspace of a failed unslotted create",
      tests: BACKEND_TESTS,
    },
    {
      id: "244-411",
      file: BACKEND,
      find: "      if (!created) throw error;\n",
      replace: "",
      change: "remove a workspace this create did not make",
      tests: BACKEND_TESTS,
    },
    {
      id: "244-412",
      file: SLOT_BINDINGS,
      find: "  if (discarded.removed) await slots.forget(leaseId).catch(() => undefined);\n  else if (isMoveUnsettled(discarded.error))",
      replace:
        "  await slots.forget(leaseId).catch(() => undefined);\n  if (!discarded.removed && isMoveUnsettled(discarded.error))",
      change: "release the binding of a workspace that could not be removed",
      tests: BACKEND_TESTS,
    },
    {
      id: "244-413",
      file: SLOT_BINDINGS,
      find: "  if (discarded.removed) await slots.forget(leaseId).catch(() => undefined);\n  else if (isMoveUnsettled(discarded.error))",
      replace: "  if (!discarded.removed && isMoveUnsettled(discarded.error))",
      change: "keep the binding of a removed workspace",
      tests: BACKEND_TESTS,
    },
    {
      id: "244-421",
      file: PROCESS,
      find: "      exit = tracked;\n      request.trackExit?.(tracked, pid);",
      replace: "      exit = tracked;",
      change: "hide a proven command's client exit from its caller",
      tests: PROCESS_TESTS,
    },
    {
      id: "244-422",
      file: PROCESS,
      find: "      cleanup,\n      Date.now() + (request.cleanupBudgetMs ?? CLEANUP_BUDGET_MS),",
      replace: "      cleanup,\n      Date.now() + CLEANUP_BUDGET_MS,",
      change: "ignore the caller's cleanup budget after a stream exits",
      tests: PROCESS_TESTS,
    },
    {
      id: "244-423",
      file: PROCESS,
      find: "      request.onHostDrainBound,\n      Date.now() + (request.cleanupBudgetMs ?? CLEANUP_BUDGET_MS),",
      replace: "      request.onHostDrainBound,\n      Date.now() + CLEANUP_BUDGET_MS,",
      change: "ignore the caller's cleanup budget at the host drain bound",
      tests: PROCESS_TESTS,
    },
    {
      id: "244-424",
      file: PROCESS,
      find: "  request.trackExit?.(child.exited, child.pid);\n",
      replace: "",
      change: "never report a stream's client exit",
      tests: PROCESS_TESTS,
    },
    {
      id: "244-431",
      file: PROBE,
      find: "      if (problem === undefined) invocation = await this.options.probeInvocation(unit.name);",
      replace: "      invocation = await this.options.probeInvocation(unit.name);",
      change: "probe the invocation boundary of a unit that failed inspection",
      tests: PROBE_TESTS,
    },
    {
      id: "244-432",
      file: PROBE,
      find: " invocation = await this.options.probeInvocation(unit.name);",
      replace: " invocation = {};",
      change: "never probe the invocation boundary",
      tests: PROBE_TESTS,
    },
    {
      id: "244-433",
      file: PROBE,
      find: "unavailable.slice(0, 2048)",
      replace: "unavailable",
      change: "report an unbounded invocation problem",
      tests: PROBE_TESTS,
    },
    {
      id: "244-434",
      file: PROBE,
      find: "  if (unavailable !== undefined)\n    return `; invocation isolation unavailable: ${unavailable.slice(0, 2048)}`;\n",
      replace:
        '  if (unavailable === undefined) return "; invocation isolation unavailable: swapped";\n',
      change: "swap the gated and ungated probe details",
      tests: PROBE_TESTS,
    },
    {
      id: "244-441",
      file: EXECUTION,
      find: '  const leafName = gated ? `invoke-${randomUUID()}` : "";',
      replace: "  const leafName = `invoke-${randomUUID()}`;",
      change: "gate an exec the host cannot place",
      tests: EXECUTION_TESTS,
    },
    {
      id: "244-442",
      file: EXECUTION,
      find: '  const leafName = gated ? `invoke-${randomUUID()}` : "";',
      replace: '  const leafName = "";',
      change: "never gate an exec",
      tests: EXECUTION_TESTS,
    },
    {
      id: "244-451",
      file: WRAPPER,
      find: '\'if [ -n "$leaf" ]; then i=0;',
      replace: "'if false; then i=0;",
      change: "run the workload before it is in its leaf",
      tests: WRAPPER_TESTS,
    },
    {
      id: "244-452",
      file: WRAPPER,
      find: '[ "$line" != "0::/$leaf" ] || break;',
      replace: '[ "$line" = "0::/$leaf" ] || break;',
      change: "start the workload in any cgroup but its leaf",
      tests: WRAPPER_TESTS,
      linux: [
        "packages/backends/test/exec-wrapper-descriptors.test.ts",
        "packages/backends/test/linux-real/invocation.test.ts",
      ],
    },
    {
      id: "244-453",
      file: WRAPPER,
      find: "< /proc/self/cgroup || exit 125;",
      replace: "< /proc/self/cgroup || break;",
      change: "start the workload when its cgroup cannot be read",
      tests: WRAPPER_TESTS,
    },
  ],
};
