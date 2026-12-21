# Pre-production security review record (#62, #166)

**Status: in progress, not complete.** This is a working record, not a completed review. Audit fixes #209, #210, #211 and #212 are merged. The [written review index](#merged-reviews) lists the node plane, workspace, registry proxy, path-handling, fetch and exec reviews. Each review is scoped to its own revision. There is no final reviewed commit, no final mutation pass and no sign-off. The record states no result for any host and no deployment state. Nothing here certifies the backend or approves its use for untrusted code.

The review covers issue #62. The Linux production gate, issue #166, supplies its adversarial evidence. Neither issue is closed by this file. Evidence is added only from repository source or from a run recorded under [Target-host results](#target-host-results).

## Reviewed revision (commit)

Not recorded. The final fix round has not finished, so no commit has been reviewed as final. Record the full commit hash here only when it has.

The merged fixes below are ancestors of `40f51d50764389b93d80d07ceacecf10f49f0a0c`, the base of this record. That is not a review of that commit.

## Scope

In scope for this record:

- Backend: `linux-container`, implemented by the rootless Podman backend in [`packages/backends/src/linux`](../../packages/backends/src/linux).
- Host: Linux with cgroup v2 and rootless Podman, as the [host preflight](../../packages/backends/src/linux/validation.ts) requires.
- Interfaces: the lease unit, command execution, workspace sync, dependency fetch units, and lease release.

Out of scope: `darwin-native`, `linux-guest` and `darwin-vm`. They provide no isolation yet and must not run untrusted code (see [SECURITY.md](../../SECURITY.md)). Fleet admission and placement belong to the embedder (see [product rules](../product.md)).

## Merged evidence

Each link is scoped to what its source and tests establish. A test is evidence only for the claim it is linked to.

| Evidence                                                                                               | Scope                                                                                                               | Does not show                                                      |
| ------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------ |
| [Security posture in SECURITY.md](../../SECURITY.md) (merged in #191)                                  | Per-claim links from configuration and policy source to the tests that check them                                   | Anything in its "Not claimed yet" list                             |
| [Adversarial workload set and procedure](adversarial-workloads.md) (merged in #194)                    | Five hostile workloads, their containment criteria and the fail-closed reading rules                                | A result: the document describes a procedure, not an outcome       |
| [Real-Podman adversarial suite](../../packages/backends/test/linux-real/adversarial-workloads.test.ts) | Runs the five cases against real units on a prepared host                                                           | Any host the suite has not been run on                             |
| [Containment criteria tests](../../packages/backends/test/linux/adversarial-criteria.test.ts)          | The pure criteria that judge each case, without a host                                                              | Real containment; they judge supplied observations                 |
| [Real-Podman backend tests](../../packages/backends/test/linux-real/backend.test.ts)                   | Probe availability, network and root filesystem settings, identity settings, resource limit settings, lease reaping | Workload saturation or in-lease privilege-gain attempts            |
| [Dependency fetch tests](../../packages/backends/test/linux-real/dependency-fetch.test.ts)             | Fetch unit settings, redirect handling, release during a fill                                                       | Byte or inode caps on dependency fills                             |
| [Workspace quota tests](../../packages/backends/test/linux-real/workspace-quota.test.ts)               | `/tmp` byte limit; slot byte quota when an operator provisions a slot                                               | Inode exhaustion on the slot; any run without the provisioned slot |
| [Executor lease tests](../../packages/backends/test/linux-real/executor-lease.test.ts)                 | Container removal after a full lease lifecycle; slot retirement after an injected stop failure                      | Every teardown path or race                                        |

## Merged reviews

These are static source reviews, not fix records. Each entry lists the revision it reviewed, not a final reviewed revision or a target-host result. Indexing a review does not close its findings.

- [Node control-plane and data-plane review](node-plane-audit.md) (#214): dispositions checked against `40f51d50764389b93d80d07ceacecf10f49f0a0c`.
- [Workspace sync, slots and helper audit](linux-backend-audit-workspace.md) (#206): checked against `09f8adfef883f4bdfa4aba95e4197f395dc48c30`.
- [Registry proxy, fetch unit and process runner review](linux-backend-audit-proxy.md) (#227): checked against `c875fda7d84c98785b2aa982e46a214abcafd86b`.
- [Path-handling audit](linux-backend-audit-paths.md) (#196): checked against `e99f5928b40da2c2f3141a18414402c89fcbe818`.
- [Fetch-path audit](linux-backend-audit-fetch.md) (#198): checked against `8e3e3f266db61cbd0953ffd491a5459e999daf43`.
- [Exec-path audit](linux-backend-audit-exec.md) (#204): reviewed revision `8e3e3f266db61cbd0953ffd491a5459e999daf43`; references rechecked against `9aa07588d39c7ed798c52aef3109aa5e625c7ca0`. Covers exec input handling, cleanup and the differences between the node service and direct backend paths. Sources and tests were inspected, not run.

## Audit rounds and fixes

Audit rounds have produced the fixes below. The table under [Findings table](#findings-table) lists each fix with its commit.

- **#209**, commit `10deafb`: bounds request-header nesting depth and `execToken` length. Its tests: `packages/node/test/data-plane-header-bounds.test.ts` and `packages/contract/test/schemas/exec-token-length.test.ts`.
- **#210**, commit `0d8d0c6`: enforces per-client sync body limits and prechecks uploads. Its tests: `packages/node/test/data-plane-body-admission.test.ts`, `packages/node/test/node-service-precheck.test.ts` and `packages/executor/test/workspace/sync-plan-lookup.test.ts`.
- **#212**, commit `7036830`: bounds refusal events, exec ids and concurrent event streams. Its tests: `packages/node/test/control-event-streams.test.ts` and `packages/node/test/lease-retention.test.ts`. Lifecycle-row retention is a follow-up and is not covered.
- **#211**, commit `40f51d5`: bounds queued acquires per client and per node, and makes the priority check count only pending acquires whose client is eligible. Queue limits: the node-wide bound defaults to 1024 and the per-client bound to 64, both configurable, and a request that would have to wait while a bound is full is refused with `ConcurrencyCap` ([section 3.4](../contracts/sandbox-v1.md#34-refusal-reasons)). Its tests:
  - Queue limits: `packages/node/test/admission-pending.test.ts` and `packages/node/test/control-acquire.test.ts`.
  - Priority eligibility: `packages/node/test/admission-pending.test.ts`, `packages/node/test/admission-pending-book.test.ts` and `packages/node/test/admission-poll-memo.test.ts`.
  - Also touched: `packages/node/test/admission.test.ts`.

These tests are individual tests, each tied to the change it ships with. They show that the described bound is enforced. For #211 this record also notes a local targeted check: eight mutants of the poll-memo logic were killed by `packages/node/test/admission-poll-memo.test.ts` on Bun 1.4.3 at test commit `2d34ae3`, and that file is identical in the merged tree. It was a local run of those eight mutants only, not a full mutation pass, and it is not a run on a target host. They are not the final mutation pass: that pass is pending and runs over the fix code as a whole after the final fix round (see [Mutation pass over fix code](#mutation-pass-over-fix-code)).

The adversarial cases and the criterion for each are defined in [adversarial-workloads.md](adversarial-workloads.md). A skipped, timed-out or unobservable case is not containment evidence, and the hosted CI run cannot exercise `disk-fill`.

## Threat model

The threat model is the one in [SECURITY.md](../../SECURITY.md#threat-model). In summary:

- **Assets:** the operator's credentials and home directory, the host's other workloads, other leases, and the host network.
- **Attacker:** code running inside a sandbox, and anything that code writes to its workspace. It is assumed to be hostile and to try resource exhaustion, probing of host kernel interfaces and network access.
- **Trusted:** the node operator, the executor process, and a client holding a valid lease credential within that lease's scope.
- **Trust boundaries:** the rootless Podman unit around each lease; the workspace, cache and staging binds; the command environment allowlist; and the node's credential and admission checks.
- **Operator assumptions:** a host that meets the preflight; the delegated cgroup controllers; and, for hard disk caps, an operator-provisioned project-quota slot.
- **Not attacker models:** a malicious operator, credentials the client owns, and fleet-level concerns, as listed under "Out of scope" in [SECURITY.md](../../SECURITY.md#out-of-scope).

## Limits of the evidence

- The evidence is for the Linux rootless Podman backend only.
- Configuration checks show that a setting was requested or inspected. They do not show that a workload was contained.
- Pure criteria tests show how observations are judged. They are not observations.
- Hosted CI cannot provision a project quota, so it cannot supply `disk-fill` evidence. A passing hosted run covers the other four cases at most.
- A pass reflects one revision, one host configuration and one run. It does not carry over to other hosts, kernels or images.
- Adversarial workloads are bounded samples. Passing them does not show that no escape exists.

## Known unresolved evidence

The following is open. Items come from the "Not claimed yet" list in [SECURITY.md](../../SECURITY.md#not-claimed-yet) and from this record's own gaps.

- Per-kind seccomp or a verified default profile.
- In-lease privilege-gain attempts, and resource enforcement under saturation for PIDs, memory and CPU beyond the adversarial cases.
- General workspace confinement, cross-lease confinement and credential absence across all inputs and mounts.
- Hard byte and inode caps on every workspace, and on dependency fills.
- Independent stop proof across all teardown races and failure paths.
- A complete, exercised `disk-fill` result, which depends on operator-provisioned quota.
- The credential-policy review below.
- Remaining evidence gaps in the [node plane review](node-plane-audit.md).
- The final fix round and the final mutation pass over fix code below.
- Any result for a target host. None is recorded.

## Target-host results

<!-- Intentionally empty. Add a dated entry only from a completed run, with the sanitized summary described in adversarial-workloads.md. -->

## Rootless Podman hardening probe evidence

Not recorded. Probe results belong under [Target-host results](#target-host-results) once a run exists.

## Escape test results

Not recorded. Outcomes for the five cases in [adversarial-workloads.md](adversarial-workloads.md) belong under [Target-host results](#target-host-results).

## Credential-policy review

Not recorded. It must cover credential handling across inputs, the command environment, mounts and outputs.

## Resource-exhaustion tests

Not recorded here. The fork-bomb, disk-fill and memory-exhaust cases are defined in [adversarial-workloads.md](adversarial-workloads.md). Their results belong under [Target-host results](#target-host-results).

## Findings table

The table lists only the fixes named in [Audit rounds and fixes](#audit-rounds-and-fixes). Severity is not recorded in this repository. It is not a complete list of findings, and its absence of other rows is not a statement that there are none. The node draft #214 has no row because it has no merged commit.

| ID   | Severity          | Status                                  | Fix commit                               |
| ---- | ----------------- | --------------------------------------- | ---------------------------------------- |
| #209 | Not recorded here | Fix merged; final mutation pass pending | 10deafbc214731ee17e6ef58cb0be0d653fe244b |
| #210 | Not recorded here | Fix merged; final mutation pass pending | 0d8d0c6aa3b15ae630f78a45f2d05599b20dd263 |
| #212 | Not recorded here | Fix merged; final mutation pass pending | 7036830f64c245a87e085700d7d83a5bc6890ef5 |
| #211 | Not recorded here | Fix merged; final mutation pass pending | 40f51d50764389b93d80d07ceacecf10f49f0a0c |

## Mutation pass over fix code

Pending. No final mutation pass has been recorded. It runs after the final fix round and records the mutations applied to the fixes and the tests that detected them. The individual tests listed under [Audit rounds and fixes](#audit-rounds-and-fixes) do not stand in for it. The eight-mutant local check noted there covers only the #211 poll memo and is not a result of this pass.

## Statement of what is not covered

See [Scope](#scope), [Limits of the evidence](#limits-of-the-evidence) and [Known unresolved evidence](#known-unresolved-evidence). Anything not linked above is not covered.

## Sign-off

Not signed off. These fields stay empty until the final fix round and the final mutation pass are complete.

- Name:
- Role:
- Date:

No high-severity finding may remain open after the final fix round, and the mutation pass must have no surviving mutant.
