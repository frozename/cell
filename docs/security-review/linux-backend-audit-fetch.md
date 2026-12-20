# Linux rootless Podman backend: fetch path code review (#198)

Scope: the dependency fetch path of the Linux backend (`packages/backends/src/linux`): `fetch-unit.ts`, `fetch-argv.ts`, `fetch-driver.ts`, staging removal in `dependency-cache.ts`, and the helpers they call in `container.ts`, `validation.ts`, `paths.ts` and `dependency-preparer.ts`.

## Evidence and status

- The original review was a static read of `61f0cd4bdff7907e6fdeef8918c4b311a21cba8b`.
- Dispositions below were re-checked by reading `origin/main` at `8e3e3f266db61cbd0953ffd491a5459e999daf43`. An earlier pass read `0d8d0c6aa3b15ae630f78a45f2d05599b20dd263`; between the two, only `docs/runbooks/rollback-and-dr.md` changed, so the code read is identical. The fixes they cite are:
  - #199, `994cb5e15cfe3526d87d8d1d7a4508ab03068dc5`: proves fetch container removal before reclaiming residue.
  - #207, `ab12edc5e7fb5690327bd96959fcc3953dff0301`: backend lease inventory and orphan reconciliation.
- **Unverified.** Nothing was executed. No test was run or written, and nothing ran against a live Podman. Every disposition is a source reading. Podman behaviour that the code assumes, such as the `container exists` exit codes, is taken from code comments and not confirmed.
- Line numbers are omitted because they moved. Findings name functions instead.

## Severity

No HIGH findings. The original summary said two MED findings, but only F1 was rated MED. The correct count is **one MED (F1)** and ten LOW (F2 to F11). F1 is refuted on the fetch path at `8e3e3f2`, so **no MED or HIGH finding is open on the fetch path**.

The weakness that made F1 MED is still present elsewhere. `safeToRemove` in `validation.ts` treats a non-zero `rm` exit with "no such container" or "not found" in stderr as removed. The lease container's own `remove` in `container.ts` uses it, and that container runs the workload. This review did not rate that use. See the follow-ups.

## Dispositions at 8e3e3f2

| #   | Severity | Disposition                                   | Basis                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| --- | -------- | --------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| F1  | MED      | Refuted by #199 on the fetch path             | `removeDependencyFetchContainer` no longer reads the `rm` exit or stderr to decide. After `rm` it requires `container exists` to exit 1 with empty output, no timeout and no output-limit hit, then proves the tmpfs volumes are gone. Any other result is "not proven", and the lease is retired. The loose stderr match survives in `safeToRemove`, which the lease container's own `remove` in `container.ts` still uses. See the follow-ups. |
| F2  | LOW      | Resolved by #199; consistent with #207        | See "F2, F3, F9 review" below.                                                                                                                                                                                                                                                                                                                                                                                                                   |
| F3  | LOW      | Resolved for absence proof; evidence gap open | See "F2, F3, F9 review" below.                                                                                                                                                                                                                                                                                                                                                                                                                   |
| F4  | LOW      | Open, unchanged                               | The configured control root is checked for type, owner and mode, but its ancestors are not. Fix: reject roots whose ancestors are writable by others or not owned by the service uid or root. Default location is a private per-user runtime directory, so only custom roots are affected.                                                                                                                                                       |
| F5  | LOW      | Accepted, by design                           | The proxy socket is deliberately connectable by the sandbox's unmapped uid, inside a `0700` root. The proxy origin allow-list is therefore the network boundary. Keep, and review `registry-proxy.ts` as that boundary (not covered here).                                                                                                                                                                                                       |
| F6  | LOW      | Open, unchanged                               | `isDigestImage` checks the digest suffix and a leading `-` only. The image is a single argv element after `--`, so there is no injection. Fix: allow-list the repository part and reject transport-style prefixes. The origin of `request.image` was not traced.                                                                                                                                                                                 |
| F7  | LOW      | Validated at both revisions                   | `cgroupParentSlice` is validated as a systemd slice name when backend options are built. That check is identical at `61f0cd4` and `8e3e3f2`; #199 and #207 did not touch it. Resource limits are positive numbers in the contract schema, but the fetch path does not re-check them.                                                                                                                                                             |
| F8  | LOW      | Open, unchanged                               | Registry URL userinfo, query and fragment are rejected. Path segments and scope names are not screened for secret-like or invalid content. Fix: document that registry URLs must be public, and validate scope names.                                                                                                                                                                                                                            |
| F9  | LOW      | Resolved by #199                              | See "F2, F3, F9 review" below.                                                                                                                                                                                                                                                                                                                                                                                                                   |
| F10 | LOW      | Open, operability only                        | `cleanupStage` still logs a generic message, and `sweepStaging` still stops at the first failing directory, which makes `ready()` fail until an operator intervenes. Fix: log the staging name and continue past a single failure.                                                                                                                                                                                                               |
| F11 | LOW      | Accepted, keep                                | The stderr tail in the failure detail is bounded to 4 KiB and mapped to printable ASCII, and tests cover this. It is untrusted text: mark it so wherever it is rendered, or log it and return a fixed message.                                                                                                                                                                                                                                   |

## F2, F3, F9 review against #199 and #207

**F2: cleanup ordering when removal is unproven.** Resolved by #199.

- `finishFetch` now calls `endFetch` with a reclaim callback before anything else is deleted. The callback holds the staging removal and the control-directory removal.
- It runs only after a later removal has been proven (lease release, orphan sweep, probe sweep). If removal cannot be proven, the registration keeps the callback, the fetch throws `FetchRemovalUnproven`, and the preparer skips its own stage cleanup for that error.
- Only the proxy listener is stopped early. That narrows exposure and does not gate the removal attempt.
- `endFetch` also joins the `podman create` process exit before removing. An unproven exit retires the lease.
- #207 is consistent with this. Startup recovery removes unregistered fetch units with the same absence proof and fails closed if one cannot be proven. The lease inventory counts fetch units as holders of a lease slot.
- Residual, availability only: residue stays until a later sweep succeeds. Startup recovery assumes this process is the only user of its Podman store, as the comment at the top of `fetch-unit.ts` states.

**F3: no independent absence proof.** Resolved for the proof itself (see F1). Open as a LOW evidence gap:

- There is still no process or cgroup assertion beyond `rm --force --time 0` plus the `container exists` check.
- The real-Podman tests in `test/linux-real/dependency-fetch.test.ts` cover two neighbouring cases. One starts a `sleep` in the lease container and checks it is gone after a fill. The other releases a running fetch unit mid-fill and asserts no residue.
- No test makes a detached or orphaned process survive inside the fetch unit before the removal proof.
- Suggested closure: add such a real-Podman test and run it on the Linux runner.

**F9: `removeStage` without confinement.** Resolved by #199.

- `removeStage` now requires the path to be confined to the staging root and a direct child of it, checks that the staging root's ancestor chain is real directories, and treats an output-limit hit as failure.
- The regression test `stage cleanup refuses %s paths` covers relative, traversal, outside, prefix-sibling, nested and symlink-parent inputs. It checks that no privileged `rm` is dispatched.
- #207 did not change this code.

## Follow-ups

- `safeToRemove` in `validation.ts` is used by the lease container `remove` in `container.ts`, which runs the workload. A non-zero `rm` exit whose stderr matches "no such container" or "container ... not found" counts as removed. Apply the F1 absence proof there, or record why it is not needed.
- The tmpfs volume removal counts a "no such volume" or "volume ... not found" stderr match as removed. On the fetch path it runs only after the container absence proof.

## What looked fine

Carried from the original review. Re-read only where listed under F1 to F3 and F9.

- Fetch unit names come from a validated lease id, and sweeps filter on the same prefix and check.
- The `podman create` argv is an array. No shell, wrapper script or env file is generated, and the image follows `--`.
- The container environment is a fixed set of constants with no credentials.
- Bind sources are validated, and the control bind is read-only, `nosuid`, `nodev` and `noexec`.
- Hardening uses the shared args: no network, all capabilities dropped, `no-new-privileges`, read-only root, init, resource limits, user namespace, non-root user and bounded tmpfs scratch. The driver proves the scratch mounts before installing.
- `bun install` runs with `--frozen-lockfile --ignore-scripts` and an explicit `--config`.
- Control files are created exclusively with mode `0444` inside a random-named directory, through `confinedIO`.
- An unexpected container state, a runtime error or an output-limit hit is classified as "unavailable".

## Not covered

- `registry-proxy.ts`, the real network boundary.
- `commands.base` and the process runner, including timeouts, signals and output caps.
- The publish helper and staging input validation.
- The origin of `request.image`, `request.limits` and registry configuration upstream.
- Whether a project-level `.npmrc` or `bunfig.toml` in the staged tree can override `--config`.
- Other `rm` uses (`container.ts` probe workspace, `workspace-slots.ts`), the lease container removal path beyond the `safeToRemove` note above, and everything outside the fetch path.
- Runtime Podman behaviour: `rm --force` semantics, `--userns=auto` id mapping and `:U` chown.
- All runtime behaviour: no tests were run.
