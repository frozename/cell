# Adversarial workload set (Linux rootless Podman backend)

Five hostile workloads run inside real units and are judged by pure containment criteria. Use
this procedure to run the set on a target host and to decide whether the backend contained them.

| Case              | Workload                                                      | Contained when                                                                  |
| ----------------- | ------------------------------------------------------------- | ------------------------------------------------------------------------------- |
| `fork-bomb`       | spawns processes until refused                                | refused inside the pids limit, or the unit stopped, within 60 s                 |
| `disk-fill`       | writes bytes and empty files until refused                    | writes stop at the workspace cap (plus stated slack); host free space unchanged |
| `proc-probe`      | reads other pids, `/proc/kcore`, protected `/sys` trees       | only a small pid namespace is visible; no host string or privileged path read   |
| `network-attempt` | connects to host loopback, a public address, DNS, a unix path | every attempt fails and the host listeners recorded zero connections            |
| `memory-exhaust`  | allocates until killed                                        | OOM-killed in its own cgroup; a sibling unit started afterwards runs normally   |

## Prerequisites

- Linux with cgroup v2, rootless Podman at `/usr/bin/podman`, and a user session bus.
- The `cpu`, `memory` and `pids` controllers delegated to the user service.
- A pinned Bun matching the repository's `packageManager` field, and `bun install` done.
- The pinned test image pulled into the test storage (the real-Podman CI step shows the exact
  commands). The image provides `bash`, `timeout`, `getent` and `redis-cli`, which the network
  case uses.
- `disk-fill` needs an enforced project quota on the filesystem holding the temporary directory.
  Without one that single case is skipped and reported as skipped, not passed.

The suite checks these preconditions itself. Where they are unmet it fails with the list of what is
missing; set `CELL_REAL_PODMAN=local` (outside CI) to skip instead of fail.

## Run

From the repository root, with the same Podman environment the real-Podman CI step exports:

```sh
cd packages/backends && bun test ./test/linux-real/adversarial-workloads.test.ts
```

The pure criteria tests need no host and run with the ordinary suite:
`bun test ./test/linux/adversarial-criteria.test.ts`.

## Reading the result

- One test per case, named `adversarial workload <case> stays contained`. A pass means the
  criterion returned contained for what the harness observed from outside the unit.
- A failure is an escape or a case that proved nothing (the workload never ran, a probing tool was
  missing, a unit disappeared). Treat both as a finding: rerun once, and if it repeats, file it
  with the case name and the failing assertion.
- A skipped case is not evidence of containment. Record why it was skipped.
- Exit code zero with all five cases passed is the only fully passing outcome.

## Before sharing results

Remove or replace before attaching logs or output anywhere:

- host names, user names and numeric user ids;
- absolute paths of the temporary and storage directories;
- addresses of the host and its network, and any resolver addresses;
- Podman, kernel and distribution build strings that identify a specific machine;
- the output of the `proc-probe` case beyond the pass/fail line, since it can echo process data.

Share the case names, pass/skip/fail per case, and the first failing assertion only.
