# Security policy

cell runs code that its operator does not trust (tests, builds and tools written by agents) on hosts that also hold things the operator does care about. Its whole purpose is to contain that code. This document says which versions are supported, how to report a vulnerability privately, and what cell does and does not promise.

## Supported versions

cell is pre-1.0 and ships a single line. Security fixes land on `main`; there are no maintenance branches.

| Version        | Supported            |
| -------------- | -------------------- |
| `main`         | yes                  |
| anything older | no; update to `main` |

## Reporting a vulnerability

Report privately, never in a public issue or pull request:

1. Open <https://github.com/frozename/cell/security/advisories>.
2. Choose **Report a vulnerability**.
3. Include the affected commit, the host OS and isolation flavour, reproduction steps and the impact you observed.

cell is maintained by one developer. There is no formal SLA; allow reasonable time for a response before any public disclosure, and coordinate disclosure in the advisory thread.

## Threat model

- **Untrusted:** everything that runs inside a sandbox, and everything it writes to its workspace.
- **Trusted:** the node operator, the executor process, and a client holding a valid lease credential, within the scope of that lease.
- **Goal:** a sandboxed process cannot read the operator's credentials or home directory, cannot reach the network unless its kind allows it, cannot exceed its resource limits, and cannot affect other sandboxes or the host's other workloads beyond the limits it was admitted with.

## Security posture

Every claim in this section must link to the source that implements it and the test that proves it. A claim without both is removed.

The claims below apply only to `linux-container` on Linux with rootless Podman. They are evidence for [pre-production review #62](docs/security-review/README.md), not certification. The linked tests define the scope of the evidence; the sibling change’s adversarial workload set is additional input for that review.

- **Backend availability.** The [host preflight](packages/backends/src/linux/validation.ts) requires rootless Podman, the systemd cgroup manager, cgroup v2, and delegated memory, PID, and CPU controllers. The [real-Podman test](packages/backends/test/linux-real/backend.test.ts) requires an available probe, and the [backend tests](packages/backends/test/linux/backend.test.ts) exercise refusal for a non-systemd manager and a missing PID controller.
- **Network and root filesystem.** The [lease unit configuration](packages/backends/src/linux/podman-dialect.ts) sets `--network=none` and `--read-only`. The [real-Podman lease test](packages/backends/test/linux-real/backend.test.ts) checks both in inspection and checks for no default IPv4 route and a read-only root mount inside the unit. The built-in [dependency fetch unit](packages/backends/src/linux/fetch-argv.ts) uses the same flags; its [real-Podman test](packages/backends/test/linux-real/dependency-fetch.test.ts) checks the settings and the read-only control bind. Fetches still use a [registry proxy](packages/backends/src/linux/fetch-unit.ts); the same test file checks that a redirect does not reach an unconfigured origin.
- **Identity and privilege settings.** The [unit configuration](packages/backends/src/linux/podman-dialect.ts) requests an automatic user namespace, a non-root user, `--cap-drop=ALL`, and `no-new-privileges`; the [create test](packages/backends/test/linux/backend.test.ts) checks those arguments. The [availability probe](packages/backends/src/linux/probe.ts) requires a zero effective capability mask in the probe unit and checks the security option via [inspection](packages/backends/src/linux/probe-checks.ts); the [real-Podman probe test](packages/backends/test/linux-real/backend.test.ts) requires the probe to pass and the lease test checks the private namespace and UID mapping.
- **Seccomp profile and OCI runtime, when configured.** With `seccompProfiles` set, the [Podman dialect](packages/backends/src/linux/podman-dialect.ts) creates each unit under a [shipped profile](packages/backends/src/linux/seccomp-profiles.ts) chosen by lease kind, and with `ociRuntime` set it names the runtime. The [profile tests](packages/backends/test/linux/seccomp-profiles.test.ts) check that each profile allows nothing its documented baseline refuses a unit without capabilities, and differs from it only by the documented denials. The [create tests](packages/backends/test/linux/engine-options.test.ts) check the arguments for every lease kind and for the fetch unit, the [import tests](packages/backends/test/linux/git-import-engine.test.ts) check them for the `git-in` import container, which gets the `check-build` profile whatever its lease's kind, and the [probe tests](packages/backends/test/linux/probe-engine.test.ts) check that the probe fails when the profile or runtime Podman recorded is not the one requested. The [real-Podman test](packages/backends/test/linux-real/seccomp-runtime.test.ts) checks from inside a lease that `unshare` and `clone` with `CLONE_NEWUSER`, `setns`, `keyctl`, `add_key` and `request_key` fail with `EPERM`, and that a check lease cannot `ptrace`; with the option off it checks that `keyctl` works and that `add_key` and `request_key` fail with the default profile's `ENOSYS`. The [real-Podman fetch test](packages/backends/test/linux-real/dependency-fetch.test.ts) checks that Podman records a fetch unit under the `check-build` profile and that the fill publishes, and the [real-Podman import test](packages/backends/test/linux-real/git-in-lease.test.ts) checks that Podman records an import container under that profile and `crun` and that the import reaches the workspace. Both options are off by default, so this claim does not apply to a deployment that sets neither.
- **PID, memory, and CPU settings.** The [unit configuration](packages/backends/src/linux/podman-dialect.ts) passes the lease's PID, memory, and CPU limits, which the [create test](packages/backends/test/linux/backend.test.ts) checks. The [probe's resource checks](packages/backends/src/linux/probe-checks.ts) compare all three with Podman inspection; the [real-Podman tests](packages/backends/test/linux-real/backend.test.ts) require a passing probe and inspect PID and memory limits on a lease. This is configuration evidence, not a workload saturation result.
- **Workspace paths and mounts.** The [backend](packages/backends/src/linux/backend.ts) derives the workspace from the lease ID when no slot pool is configured; the [backend tests](packages/backends/test/linux/backend.test.ts) check that an existing directory is refused and left intact. They also check the [bind configuration](packages/backends/src/linux/podman-dialect.ts) mounts the workspace at `/workspace` and configured dependencies read-only. The [workspace path validator](packages/backends/src/linux/validation.ts) excludes the staging directory from lease mounts, and the [sync protocol](packages/backends/src/linux/workspace-protocol.ts) validates install and removal paths; the [workspace applier tests](packages/backends/test/linux/workspace-applier.test.ts) exercise staging-directory refusal and rejection of traversal and protected paths.
- **Command environment.** The [Linux environment policy](packages/backends/src/linux/environment.ts) rejects keys outside the allowlist and reserved host-affecting keys. [Exec](packages/backends/src/linux/execution.ts) passes allowed values by env file. The [backend tests](packages/backends/test/linux/backend.test.ts) cover key rejection, env-file delivery and removal, and the exact Podman client environment. The [executor](packages/executor/src/exec/core.ts) rejects an environment value when its supplied credential predicate matches, as exercised by the [forbidden-environment test](packages/executor/test/exec/structured.test.ts) ("refuses forbidden environment %j").
- **Scratch and workspace budgets.** The [tmpfs configuration](packages/backends/src/linux/tmpfs-volumes.ts) splits configured byte and inode budgets across `/tmp` and `/home/sandbox`; the [probe](packages/backends/src/linux/probe.ts) checks the sizes and inode counts from inside the unit, and the [probe tests](packages/backends/test/linux/probe.test.ts) exercise mismatches. A [real-Podman test](packages/backends/test/linux-real/workspace-quota.test.ts) checks that a write beyond the `/tmp` byte limit fails. The [sync protocol](packages/backends/src/linux/workspace-protocol.ts) rejects uploads beyond the supplied remaining byte or entry budget, as exercised by the [applier tests](packages/backends/test/linux/workspace-applier.test.ts). On an operator-provisioned slot with enforced project quota and a matching lease budget, the [backend](packages/backends/src/linux/backend.ts) performs a best-effort quota-saturation check after execution; quota-read or measurement failure is not reported as a breach. The [portable quota tests](packages/backends/test/linux/disk-quota.test.ts) exercise that classification. The [gated slot test](packages/backends/test/linux-real/workspace-quota.test.ts) checks that a workload exceeding the slot's byte limit is reported as `quota`. It runs only when a slot is provisioned and `CELL_REAL_QUOTA_WORKSPACES` and `CELL_REAL_QUOTA_SLOT_PROJECT` are supplied. The Ubuntu job of the [CI workflow](.github/workflows/check.yml) provisions a loopback XFS filesystem with enforced project quota and supplies both, which the [workflow test](test/check-ci.test.ts) pins. A green Ubuntu run is evidence for that CI runner's kernel, loopback XFS setup and Podman build only; it is not evidence for any other host.
- **Lease release and exec cleanup.** The [container lifecycle](packages/backends/src/linux/container.ts) forces unit removal on release and removes any registered fetch unit. The [real-Podman lease tests](packages/backends/test/linux-real/backend.test.ts) check background reaping after check/build execs and invocation-only cleanup on terminal/scratch abort. The [real-Podman executor lease tests](packages/backends/test/linux-real/executor-lease.test.ts) check container removal after a full `LeaseRuntime` lifecycle release ("rootless Podman supports a full executor LeaseRuntime lifecycle") and that a terminal lease retires its slot when neither the targeted stop of an invocation nor the recovery restart of its unit succeeds ("selected rootless terminal lease retires when neither targeted stop nor recovery succeeds"). The [real-Podman fetch test](packages/backends/test/linux-real/dependency-fetch.test.ts) exercises release during a fill and checks that no fetch unit or staging data remains.

### Not claimed yet

- **Seccomp in a default deployment, and gVisor.** With `seccompProfiles` unset a unit runs under the host's default profile, and no linked test verifies that profile or its syscall restrictions. The shipped profiles are bounded samples of denied calls, not a proof of what a workload can reach. `runsc` is accepted behind a probe gate, but no test runs it, its overhead is unmeasured, and whether it applies the shipped profile is unverified. The `git-in` import container gets the `check-build` profile, not one narrowed to the calls Git makes.
- **End-to-end privilege and resource enforcement.** The privilege flag and probe evidence does not cover an in-lease privilege-gain attempt; the resource setting checks do not exercise workload exhaustion or throttling for PIDs, memory, and CPU.
- **General workspace confinement and credential scrubbing.** The path and environment checks above do not establish host or cross-lease confinement or absence of credentials across all inputs and mounts. Those guarantees lack comprehensive implementing controls and end-to-end tests.
- **Hard byte and inode caps on every workspace.** Kernel caps depend on enforced, provisioned project quotas. The linked slot workload test exercises byte exhaustion, not inode exhaustion; sync entry accounting is not a kernel inode cap.
- **Hard byte and inode caps on dependency fills.** The writable staging and cache binds have no demonstrated per-fill enforcement mechanism and no linked workload test that exhausts either budget. Scratch tmpfs caps do not cover those binds.
- **Stop proof for every teardown path.** The release and invocation tests above cover specific paths; independent process-liveness checks across teardown races and failure paths are missing.

`darwin-native`, `linux-guest`, and `darwin-vm` provide no isolation yet and must not run untrusted code. These [Darwin backend entries](packages/backends/src/darwin/index.ts) use [unavailable placeholders](packages/backends/src/pending.ts), as checked by the [platform tests](packages/backends/test/platform.test.ts).

## Repository checks

- The `security` workflow runs a Gitleaks 8.30.1 self-test (`scripts/test-secret-scan.sh`) and scans the complete Git history with inline `gitleaks:allow` comments ignored. The scanner binary is checksum-pinned and findings are redacted.
- The same workflow audits every locked dependency with `bun audit`, with no ignores.
- The `check` workflow and the pre-commit hook run `scripts/secret-scan.ts` over the working tree and the staged content.

Run them locally:

```bash
bash scripts/test-secret-scan.sh
gitleaks git . --log-opts=--all --config=.gitleaks.toml --redact=100 \
  --ignore-gitleaks-allow --gitleaks-ignore-path=/dev/null --no-banner
bun audit
bun run secrets:scan
```

## Out of scope

- Admission across nodes, inference protection and node inventory: they belong to the fleet layer that embeds cell (llamactl).
- Credentials the client owns (Git push, provider keys): they never enter a sandbox, by contract.
- Denial of service by an operator against their own node.
