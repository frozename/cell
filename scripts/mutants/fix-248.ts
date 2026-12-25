import type { MutantSet } from "./types.js";

const CGROUP = "packages/backends/src/linux/invocation-cgroup.ts";

const CGROUP_TESTS = [
  "packages/backends/test/linux/invocation-cgroup.test.ts",
  "packages/backends/test/linux/invocation-cgroup-inputs.test.ts",
  "packages/backends/test/linux/invocation.test.ts",
];

export const fix248: MutantSet = {
  fix: "#248",
  commit: "28c6576250ffcbd19df27073f73b29f066f82d08",
  mutants: [
    {
      id: "248-01",
      file: CGROUP,
      find: '[ "$1" = Z ] || [ "$1" = X ] && return 0;',
      replace: '[ "$1" = X ] && return 0;',
      change: "count an exited, unreaped helper as live",
      tests: CGROUP_TESTS,
    },
    {
      id: "248-02",
      file: CGROUP,
      find: '[ "$1" = Z ] || [ "$1" = X ] && return 0;',
      replace: '[ "$1" = Z ] || [ "$1" = X ] || [ "$1" = S ] && return 0;',
      change: "count a sleeping helper as gone",
      tests: CGROUP_TESTS,
    },
    {
      id: "248-03",
      file: CGROUP,
      find: 'gone() { stat=$(cat "/proc/$1/stat" 2>/dev/null) || { [ ! -d "/proc/$1" ]; return; };',
      replace: 'gone() { stat=$(cat "/proc/$1/stat" 2>/dev/null) || return 0;',
      change: "count a helper whose state cannot be read as gone",
      tests: CGROUP_TESTS,
    },
    {
      id: "248-04",
      file: CGROUP,
      find: 'for child in $helpers $children; do gone "$child" && continue; if ! read_group',
      replace: "for child in $helpers $children; do if ! read_group",
      change: "try to move helpers that already exited",
      tests: CGROUP_TESTS,
    },
    {
      id: "248-05",
      file: CGROUP,
      find: 'for child in $helpers $children; do gone "$child" && continue; if read_group',
      replace: "for child in $helpers $children; do if read_group",
      change: "verify helpers that already exited",
      tests: CGROUP_TESTS,
      equivalent:
        "a helper that is gone stays gone: it is missing, dead or, since #283, already inside do_exit, which it never leaves. So both branches of the verification loop end in the same gone check and reach the same verdict, and the skip only saves reads. Only a PID reused between two consecutive reads could differ, and there the mutant can only refuse the placement",
    },
    {
      id: "248-06",
      file: CGROUP,
      find: 'then gone "$child" || fail "helper: cgroup unreadable"; continue; fi;',
      replace: "then continue; fi;",
      change: "skip a helper whose cgroup cannot be read",
      tests: CGROUP_TESTS,
    },
    {
      id: "248-07",
      file: CGROUP,
      find: '[ "$current" = "0::$unit" ] || fail "helper: outside the unit cgroup"; printf',
      replace: "printf",
      change: "move a helper that is not in the unit cgroup",
      tests: CGROUP_TESTS,
    },
    {
      id: "248-08",
      file: CGROUP,
      find: '> "$leaf/cgroup.procs" || gone "$child" || fail "helper: move failed"; done',
      replace: '> "$leaf/cgroup.procs" || true; done',
      change: "ignore a failed helper move",
      tests: CGROUP_TESTS,
    },
    {
      id: "248-09",
      file: CGROUP,
      find: 'then [ "$current" = "0::$leaf_group" ] || gone "$child" || fail "helper: not in the leaf";',
      replace: "then true;",
      change: "accept a live helper outside the leaf",
      tests: CGROUP_TESTS,
    },
  ],
};
