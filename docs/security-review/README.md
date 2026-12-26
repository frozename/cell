# Pre-production security review record (#62, #166)

**Status: in progress, not complete.** This is a working record, not a completed review. Audit rounds have run. Their fixes #209, #210, #211 and #212 are merged, and so are the written reviews #214, #206 and #227 (see [Merged reviews](#merged-reviews)). Each review is pinned to its own earlier revision. There is no final reviewed commit, no final mutation pass and no sign-off. A local mutation pass over the merged fix code has run. The lists for most of #244, for #247 and for #248 were last run against `main` at `18cc9eeb`, 13 of their mutants once more at `88006b29`, where the five that #325 added ran for the first time, and the other lists at `6b034ed9b`. No mutant that was run survives it. Its one Linux-only mutant, 244-452, is open: it was last run on Ubuntu 24.04 with rootless Podman at `main` `062a290e4`, where it is killed, and not since the file it mutates changed. Neither run was on a target host (see [Mutation pass over fix code](#mutation-pass-over-fix-code)). The record states no result for any host and no deployment state. Nothing here certifies the backend or approves its use for untrusted code.

The review covers issue #62. The Linux production gate, issue #166, supplies its adversarial evidence. Neither issue is closed by this file. Evidence is added only from repository source or from a run recorded under [Target-host results](#target-host-results).

## Reviewed revision (commit)

No final reviewed revision is recorded. The final fix round has not finished, so no commit has been reviewed as final. Record the full commit hash here only when it has.

Each merged review pins the revision it read, listed under [Merged reviews](#merged-reviews). Those are reviewed revisions of individual documents. They differ from one another, none is a final revision, and a review of one revision says nothing about later changes.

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

These written reviews are merged unless noted. They are static source reviews: each states its own method and limits and none certifies a host or the backend. Each entry gives the revision that review pins, not a final revision and not a sign-off.

- [Node control-plane and data-plane review](node-plane-audit.md): merged in #214, commit `f50c4df669f282c1442f109b3016ef194ad9b223`. Dispositions are tracked against `40f51d50764389b93d80d07ceacecf10f49f0a0c`; the original review read `61f0cd4bdff7907e6fdeef8918c4b311a21cba8b`. Covers request framing, credentials, admission and event delivery.
- [Workspace sync, slots and helper audit](linux-backend-audit-workspace.md): merged in #206, commit `cbca4047bf77cd973406f4ffeb546198d33b506d`. Checked against `09f8adfef883f4bdfa4aba95e4197f395dc48c30`; the original review read `61f0cd4bdff7907e6fdeef8918c4b311a21cba8b`. Covers workspace sync, the publish path, slots and the helper protocol.
- [Registry proxy, fetch unit and process runner](linux-backend-audit-proxy.md): merged in #227, commit `41ad4c961ee81ea490632c164bfefea2bad09b47`. Sources pinned at `c875fda7d84c98785b2aa982e46a214abcafd86b`. Covers request planning, the fetch unit and the Podman process runner.
- [Path-handling audit](linux-backend-audit-paths.md): merged in #196, commit `414c5d12dd4875b85a5b9594d04bc76b5c0d52c9`. Checked against `e99f5928b40da2c2f3141a18414402c89fcbe818`; the original review read `61f0cd4bdff7907e6fdeef8918c4b311a21cba8b`. Covers path handling and filesystem boundaries.
- [Fetch-path audit](linux-backend-audit-fetch.md): merged in #198, commit `70eac7db0bb943ebed85edded6e081b0d60582d3`. Checked against `8e3e3f266db61cbd0953ffd491a5459e999daf43`; the original review read `61f0cd4bdff7907e6fdeef8918c4b311a21cba8b`. Covers dependency fetch and cleanup.
- [Credential-policy review](credential-policy-review.md): added with the [credential-policy section](#credential-policy-review) of this record. Sources pinned at `6b034ed9b19e0e77a1d1c9cc48c6e2e01a0ae9f1`. Covers credential handling across inputs, the command environment, mounts and outputs. It confirmed no HIGH finding; findings C1 to C4 are open, C1 at MEDIUM. The review ran one local check and no target-host test.
- [Exec-path audit](linux-backend-audit-exec.md): merged in #204, commit `a0519fb89ce4dbdb8c9927d9328c9cc524138ea4`. Checked against `9aa07588d39c7ed798c52aef3109aa5e625c7ca0`; the earlier check read `8e3e3f266db61cbd0953ffd491a5459e999daf43`. Covers exec input handling, cleanup and interface boundaries. Statuses were rechecked against `main` on 2026-12-22: findings 1 to 8, 10, 11, 12, 14, 15 and 17 are resolved by #244, #247 and #248; 16 is partly resolved by #247; 13 is open at LOW; 9 is an accepted limitation. The review ran no runtime or target-host tests.

Open dispositions in these reviews stay open here. Merging a review does not close its findings, and the findings table below lists fixes only.

## Audit rounds and fixes

Audit rounds have produced the fixes below. Audit reports are not part of this repository, and this record does not restate their content. The table under [Findings table](#findings-table) lists each fix with its commit.

- **#209**, commit `10deafb`: bounds request-header nesting depth and `execToken` length. Its tests: `packages/node/test/data-plane-header-bounds.test.ts` and `packages/contract/test/schemas/exec-token-length.test.ts`.
- **#210**, commit `0d8d0c6`: enforces per-client sync body limits and prechecks uploads. Its tests: `packages/node/test/data-plane-body-admission.test.ts`, `packages/node/test/node-service-precheck.test.ts` and `packages/executor/test/workspace/sync-plan-lookup.test.ts`.
- **#212**, commit `7036830`: bounds refusal events, exec ids and concurrent event streams. Its tests: `packages/node/test/control-event-streams.test.ts` and `packages/node/test/lease-retention.test.ts`. Lifecycle-row retention is a follow-up and is not covered.
- **#211**, commit `40f51d5`: bounds queued acquires per client and per node, and makes the priority check count only pending acquires whose client is eligible. Queue limits: the node-wide bound defaults to 1024 and the per-client bound to 64, both configurable, and a request that would have to wait while a bound is full is refused with `ConcurrencyCap` ([section 3.4](../contracts/sandbox-v1.md#34-refusal-reasons)). Its tests:
  - Queue limits: `packages/node/test/admission-pending.test.ts` and `packages/node/test/control-acquire.test.ts`.
  - Priority eligibility: `packages/node/test/admission-pending.test.ts`, `packages/node/test/admission-pending-book.test.ts` and `packages/node/test/admission-poll-memo.test.ts`.
  - Also touched: `packages/node/test/admission.test.ts`.
- **#214** (node review) and **#206** (workspace review): merged as reviews, not fixes. They add no code change and no test. See [Merged reviews](#merged-reviews).

These tests are individual tests, each tied to the change it ships with. They show that the described bound is enforced. For #211 this record also notes a local targeted check: eight mutants of the poll-memo logic were killed by `packages/node/test/admission-poll-memo.test.ts` on Bun 1.4.3 at test commit `2d34ae3`, and that file is identical in the merged tree. It was a local run of those eight mutants only, not a full mutation pass, and it is not a run on a target host. They are not the mutation pass over the fix code as a whole: that pass, and a separate partial controller check across #209 to #212, are recorded under [Mutation pass over fix code](#mutation-pass-over-fix-code).

The adversarial cases and the criterion for each are defined in [adversarial-workloads.md](adversarial-workloads.md). A skipped, timed-out or unobservable case is not containment evidence. Since #243 the Ubuntu CI job provisions a quota filesystem and requires every case, `disk-fill` included; what a green run shows is stated under [Limits of the evidence](#limits-of-the-evidence).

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
- The Ubuntu CI job provisions a sparse loopback XFS filesystem with enforced project quota, hands its slots to the real-Podman suite and sets `CELL_REQUIRE_ADVERSARIAL_ALL=1` (see the [workflow](../../.github/workflows/check.yml) and the [test that pins it](../../test/check-ci.test.ts)). A green Ubuntu run is therefore `disk-fill` and slot-quota evidence for that CI runner's kernel, loopback XFS setup and Podman build only. It is not target-host evidence, and [Target-host results](#target-host-results) stay empty until an operator run.
- A pass reflects one revision, one host configuration and one run. It does not carry over to other hosts, kernels or images.
- Adversarial workloads are bounded samples. Passing them does not show that no escape exists.

## Known unresolved evidence

The following is open. Items come from the "Not claimed yet" list in [SECURITY.md](../../SECURITY.md#not-claimed-yet) and from this record's own gaps.

- The seccomp profile of a default deployment (the shipped per-kind profiles are opt-in), the `runsc` runtime, and a profile narrowed to Git for the `git-in` import container, which runs under the opt-in `check-build` profile.
- In-lease privilege-gain attempts, and resource enforcement under saturation for PIDs, memory and CPU beyond the adversarial cases.
- General workspace confinement, cross-lease confinement and credential absence across all inputs and mounts.
- Hard byte and inode caps on every workspace, and on dependency fills.
- Independent stop proof across all teardown races and failure paths.
- A complete, exercised `disk-fill` result on a target host, which depends on operator-provisioned quota. The Ubuntu CI run exercises the case on its own runner only.
- Open dispositions in the merged reviews, listed under [Merged reviews](#merged-reviews).
- The final fix round, and the final mutation pass over fix code. The pass below ran locally and, for its one Linux-only mutant, on Ubuntu 24.04 with rootless Podman at an earlier revision, not on a target host.
- Any result for a target host. None is recorded.

## Target-host results

<!-- Intentionally empty. Add a dated entry only from a completed run, with the sanitized summary described in adversarial-workloads.md. -->

## Rootless Podman hardening probe evidence

Not recorded. Probe results belong under [Target-host results](#target-host-results) once a run exists.

## Escape test results

Not recorded. Outcomes for the five cases in [adversarial-workloads.md](adversarial-workloads.md) belong under [Target-host results](#target-host-results).

## Credential-policy review

Recorded in [credential-policy-review.md](credential-policy-review.md). It is a static source review pinned at `6b034ed9b19e0e77a1d1c9cc48c6e2e01a0ae9f1`. The review ran one local check, described under its finding C1, and nothing on a target host. It covers credential handling across inputs, the command environment, mounts and outputs, and it states what was read, what was not read and what the review does not show.

The review did not confirm a HIGH finding. It records two MEDIUM and six LOW findings:

- **Open:** the node's content check on exec has no test in the node package (C1, MEDIUM); the log redaction function has no caller (C2); no test asserts a workload's complete environment (C3); sync does not scan symlink targets or path names (C4).
- **Accepted:** the checks a direct backend caller does not get (C5), and command argv and the environment file on the host (C6).
- **Resolved with the review:** stale source and test links in [SECURITY.md](../../SECURITY.md) (C7, MEDIUM, and C8).

The review is not target-host evidence. It does not show that no credential can enter a sandbox: the policy matches six pattern families and a list of file names, and nothing else. That gap stays under [Known unresolved evidence](#known-unresolved-evidence), as do the open findings.

## Resource-exhaustion tests

Not recorded here. The fork-bomb, disk-fill and memory-exhaust cases are defined in [adversarial-workloads.md](adversarial-workloads.md). Their results belong under [Target-host results](#target-host-results).

## Findings table

The table lists only the fixes named in [Audit rounds and fixes](#audit-rounds-and-fixes). Severity is not recorded in this repository. It is not a complete list of findings, and its absence of other rows is not a statement that there are none. The merged reviews #214, #206 and #227 have no row because they are reviews, not fixes; their dispositions are in the documents linked under [Merged reviews](#merged-reviews).

| ID   | Severity          | Status                                  | Fix commit                               |
| ---- | ----------------- | --------------------------------------- | ---------------------------------------- |
| #209 | Not recorded here | Fix merged; final mutation pass pending | 10deafbc214731ee17e6ef58cb0be0d653fe244b |
| #210 | Not recorded here | Fix merged; final mutation pass pending | 0d8d0c6aa3b15ae630f78a45f2d05599b20dd263 |
| #212 | Not recorded here | Fix merged; final mutation pass pending | 7036830f64c245a87e085700d7d83a5bc6890ef5 |
| #211 | Not recorded here | Fix merged; final mutation pass pending | 40f51d50764389b93d80d07ceacecf10f49f0a0c |

## Mutation pass over fix code

A mutation pass over the fix code of #209, #210, #211, #212, #244, #247 and #248 is recorded in [mutation-pass.md](mutation-pass.md). It gives the revision, the mutant counts per fix, the test that kills each former survivor, and the equivalent and Linux-only mutants. The runner and the mutant lists are in the repository, so the pass can be run again.

The pass was last run in full against the fix code on `main` at `6b034ed9b19e0e77a1d1c9cc48c6e2e01a0ae9f1`, after later changes had moved fix lines and left 30 mutants stale; those were re-pointed first. #312 then moved more fix lines. Its mutants were re-pointed, and every list with a mutated file or a named test that #312 changed was run again at `18cc9eeb82b94845c30106afa8bbbb2f40b247dc`: #247, #248 and #244 but for its dependencies list. The #209, #210, #211 and #212 lists and the #244 dependencies list were not run again. After that #319 and #325 moved, dropped and added mutants of #244, and those moved or added were run at `88006b29e176bccdf883b1da4f9701910a3eb503`. Of the 497 mutants, 478 are killed, each at the revision it was last run at, 268 by tests that were already in the tree and 210 by tests the pass added, 18 are equivalent, and none that was run survived or stayed unconfirmed. The runner counts a kill only when a failed test fails again with the mutant and its file passes without it. Those 478 ran locally under macOS with a fake Podman. The one Linux-only mutant, 244-452, was not run at any of those revisions. It was last run on Ubuntu 24.04 with rootless Podman at `main` `062a290e4` and is killed there: `the wrapper never starts a workload outside its leaf`, `targeted stop removes only its detached survivor` and `32 simultaneous invocations run in distinct leaves across four units` failed with it and passed without it. The file it mutates has changed since, so that kill stands for `062a290e4` only. Neither run was on a target host. This is not the final mutation pass, which is still pending, and a list has to be run again whenever a change moves fix code. CI checks on every change that each mutant still applies, but runs none. The individual tests listed under [Audit rounds and fixes](#audit-rounds-and-fixes) do not stand in for it. The eight-mutant local check noted there covers only the #211 poll memo and is not a result of this pass.

### Partial controller check

A controller ran a partial, manual mutation check on the #209 to #212 fixes. It is not a full mutation pass, it is not the final pass, and it is not a run on a target host. This record lists neither the mutants nor the run output.

- **At `f50c4df669f282c1442f109b3016ef194ad9b223`:** seven mutations, each making a boundary introduced by #209 to #212 stricter. The existing tests caught six. The one not caught is the inclusive token-length boundary: no test at that revision accepted a token of exactly the maximum length.
- **Regression test:** #229 is merged in commit `73c4328e723329368a3ee7e166a5b9ada9c77955`. It adds one test in `packages/node/test/data-plane-header-bounds.test.ts` that accepts a valid token of exactly the documented maximum length.
- **At `73c4328e723329368a3ee7e166a5b9ada9c77955`**, the merged #229 commit: the controller repeated the same seven stricter boundary mutations. All seven unmutated focused baselines passed, and each of the seven mutations was detected by an assertion failure. This result belongs to that commit.

Neither result covers mutations beyond those seven, other fix code, or the final fix round, and neither carries over to later revisions. The result at `73c4328` shows the seven mutations detected there. It is not a full or final mutation pass.

## Statement of what is not covered

See [Scope](#scope), [Limits of the evidence](#limits-of-the-evidence) and [Known unresolved evidence](#known-unresolved-evidence). Anything not linked above is not covered.

## Sign-off

Not signed off. These fields stay empty until the final fix round and the final mutation pass are complete.

- Name:
- Role:
- Date:

No high-severity finding may remain open after the final fix round, and the mutation pass must have no surviving mutant.
