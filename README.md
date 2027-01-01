# cell

<p align="center">
  <img src="./.github/branding/logo.png" alt="Cell logo" width="640" />
</p>

**Isolated, leased execution sandboxes behind a small versioned contract.**

`cell` runs commands inside isolated workspaces on a single host. A client acquires a lease for a sandbox kind, syncs files in, runs commands with streamed output, and releases the lease. It is a runtime for clients such as `penumbra` and embedders such as `llamactl`.

> **Pre-alpha.** Use trusted workloads only. The Linux backend uses rootless Podman. The macOS backends are planned and currently report themselves unavailable. Cell is vendored into `llamactl` as a pinned snapshot, but it is not deployed: production cutover is blocked on the pre-production security review (#62) and the Linux-host deployment gate (#166). The sandbox v1 contract is a draft pending conformance suites.

## Why

A client and a node need a small, versioned boundary rather than shared runtime internals. Cell makes the contract the only coupling between them.

- **Fail closed.** A missing backend, unknown kind, contract mismatch, or invalid credential refuses the work. Cell does not fall back to weaker isolation.
- **Distinguish refusal from failure.** "Did not run" is separate from "ran and failed." A client can fall back without mistaking a refusal for a command result.
- **Keep credentials out.** The environment is an allowlist re-checked on the node. Workspace sync rejects credential files and scans content for token shapes.
- **Make isolation explicit.** Network is per kind and denied by default. No kind gets the host network. Each flavour documents what it does and does not isolate.
- **Bound every lease.** Leases have a TTL, resource limits, and an output cap. Expiry kills lease processes at the next sweep or lease-store call that expires the lease (see [When expiry takes effect](./docs/embedding.md#when-expiry-takes-effect)); garbage collection does not delete a workspace held by a live lease.
- **Make outcomes observable.** Every lease and refusal produces a structured event with its reason.

Cell does not provide fleet admission or placement; `llamactl` owns those. It is not a model inference runtime, a credential broker beyond the contract, a source-control workflow, a central broker, or a multi-tenant hosting service for strangers. A client owns write-back; Cell has no worktree of record, `git push`, pull request, or land operation.

## What it does

- **Leases.** A client acquires, renews, lists, and releases bounded sandbox leases. A node owns its acquire queue and priority.
- **Kinds and classes.** The contract defines work kinds, allowed flavours, network policy, resource guidance, and lease bounds.
- **Workspace sync.** Manifest comparisons avoid transferring unchanged files. A one-file edit sends just that file. `sync-apply` is capped at 512 MiB.
- **Dependency prepare.** An opt-in registry fetch prepares dependencies separately from lease execution. A prepared-dependency cache hit skips reinstalling.
- **Admission and host gates.** Nodes report pool capacity and host gates, and refuse work with a defined reason when admission conditions are not met.
- **Streamed execution.** Commands run with streamed output. The client distinguishes a refusal from a command exit code.
- **Structured events.** Lease activity and refusal reasons are observable through the node contract.
- **A client SDK and conformance package.** Clients use the contract and SDK. `@cell/conformance` holds the contract's schema and exit-table fixtures; the behavioural node suite is planned (#121).

## How it fits together

`penumbra` decides what runs remotely and owns its worktree, Git, and write-back. It spawns the `llamactl sandbox run` client CLI, which uses the SDK to reach a Cell node embedded in `llamactl` over separate control and data planes.

```mermaid
flowchart LR
  subgraph Client
    P[penumbra]
    CLI[llamactl sandbox run]
    SDK["@cell/sdk"]
    P --> CLI --> SDK
  end

  subgraph Transport
    CP[Pinned HTTPS tRPC control plane]
    DP[SSH forced-command data plane]
  end

  subgraph Embedder
    L[llamactl]
    N["@cell/node"]
    E["@cell/executor"]
    B["@cell/backends"]
    Podman[Rootless Podman unit]
    L --> N --> E --> B --> Podman
  end

  SDK --> CP
  SDK --> DP
  CP --> N
  DP --> N
```

The package dependency layers are enforced by `eslint.config.mjs` and `test/workspace-layout.test.ts`.

```text
sdk ──────────► contract
conformance ──► contract, sdk
executor ─────► contract
backends ─────► contract, executor
node ─────────► contract, executor, backends
```

See [`docs/architecture.md`](./docs/architecture.md) for the layers and module boundaries.

## Packages

All six packages are private, version `0.0.0`, unpublished, and export raw TypeScript.

| Package             | Role                                                                                                                                            | May import                                           |
| ------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------- |
| `@cell/contract`    | Versioned sandbox contract: types, Zod schemas, and the contract version. Pure; no `node:*` or `bun`.                                           | `zod` only                                           |
| `@cell/sdk`         | Client SDK for the pinned HTTPS control plane and SSH data plane; exports `runClient`, `runClientOutcome` and `createClientDependencies`.       | `@cell/contract`                                     |
| `@cell/conformance` | Conformance fixtures for implementations.                                                                                                       | `@cell/contract`, `@cell/sdk`                        |
| `@cell/executor`    | Node executor for lease-scoped execution, workspaces, and backend selection; defines `IsolationBackend`.                                        | `@cell/contract`                                     |
| `@cell/backends`    | Isolation backends, organized by host OS under `src/<os>/`.                                                                                     | `@cell/contract`, `@cell/executor`                   |
| `@cell/node`        | Transport-independent node service for credential verification, admission, replay protection, workspace and filesystem policy, and lease state. | `@cell/contract`, `@cell/executor`, `@cell/backends` |

Platform checks are restricted to the OS dispatch in `packages/backends/src/index.ts`. The environment is read only in the registry `packages/executor/src/env.ts`, which lists every `CELL_*` variable, such as `CELL_ROOT`.

## Kinds and classes

The contract defines these kinds:

`check`, `build`, `terminal`, `agent`, `eval`, `service`, `scratch`, and `macos-ui`.

Flavours are `linux-container` (Linux host and sandbox), `darwin-native` (macOS host and sandbox), `linux-guest` (macOS host and Linux sandbox), and `darwin-vm` (macOS host and sandbox).

| Kind       | Allowed flavours                   | Runtime network | Size guidance (`memGiB` / `cpuPct`) | Lease bound                 |
| ---------- | ---------------------------------- | --------------- | ----------------------------------- | --------------------------- |
| `check`    | `linux-container`, `darwin-native` | `none`          | `check-m`: 6 / 200                  | ≤ 900 s                     |
| `build`    | `linux-container`, `darwin-native` | `none`          | `build-m`: 8 / 400                  | ≤ 1800 s                    |
| `terminal` | `linux-container`, `linux-guest`   | `none`          | `term-s`: 4 / 100                   | ≤ class `timeoutS` + 60 s   |
| `agent`    | `linux-container`, `linux-guest`   | `brokered`      | `agent-m`: 6–8 / 200                | ≤ 3600 s                    |
| `eval`     | `linux-container`                  | `brokered`      | `l`: 12 / 400                       | ≤ 7200 s                    |
| `service`  | `linux-container`                  | `lease-private` | `svc-s`: 2 / 100                    | ≤ 14400 s                   |
| `scratch`  | `linux-container`                  | `none`          | `s`: 3 / 100                        | ≤ 1800 s idle, 7200 s total |
| `macos-ui` | `darwin-vm`                        | `brokered`      | 8+ / 400                            | ≤ 7200 s                    |

These are policy bounds, not availability guarantees. In v1, `service` and all brokered kinds (`agent`, `eval`, and `macos-ui`) are reserved and refused with `KindNotOffered`. The `open` runtime network is reserved and never granted. `check` and `build` are the working path today. The node provisions `terminal` and `scratch` only when the `git-in` import is turned on (`gitIn: "on"` in the node dependencies and `gitImport: true` in the Linux backend options), because their workspace arrives only through `git-in`; it is off by default, so by default those classes are not offered and acquire refuses them (see [Git-in import](./docs/operator-guide.md#git-in-import)). PTY attach and the rest of the interactive workspace stage are planned (#169).

A class carries `limits` (`memGiB`, `cpuPct`, `pids`, `timeoutS`, and `outputMaxBytes`, plus optional `diskGiB` and `inodes` on Linux-only classes), `maxTtlS`, optional `idleTtlS` for `scratch`, and `network`. Prepare network policy is `none` or `registry`; `registry` is only for `check` and `build`.

## Quick start

The repository requires Bun 1.4.3. Install dependencies and run the blocking CI checks:

```bash
# Install dependencies and git hooks.
bun install

# Run every blocking CI step in CI order.
bun run check:ci
```

To try one in-process Linux lease, follow [`examples/embedder/README.md`](./examples/embedder/README.md). It uses the real Linux container backend without HTTPS, SSE, or SSH listeners. The example requires Linux, Bun 1.4.3, Git, and rootless Podman configured with subuid/subgid, a systemd user session, and delegated cgroups. On success, the sandbox prints `hello from cell` and exits `0`.

## Client CLI

The implemented client surface is `llamactl sandbox`, built on `@cell/sdk`'s `runClient`. The `run` exit and stderr contract is defined in section 5 of the [sandbox v1 contract](./docs/contracts/sandbox-v1.md).

```text
llamactl sandbox run --worktree <absolute> --cwd <relative-or-dot> --class <test|typecheck|lint|build>
  --local defer --shadow never [--timeout <seconds>] --tag <tag> -- <child argv...>
llamactl sandbox offer
llamactl sandbox list
llamactl sandbox release <lease-id>
```

The `run` command maps `test`, `typecheck`, and `lint` to kind `check`, class `check-m`, TTL 900, and priority 3. `build` maps to kind `build`, class `build-m`, TTL 1800, and priority 2.

| Exit code            | Meaning                                                                                                                                        |
| -------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| The check's own code | `test`: `0` or `1`; `typecheck` and `lint`: `0`, `1`, or `2`. This is a final result.                                                          |
| `75`                 | Did not run; stderr contains `llamactl sandbox: DEFER <reason>`. There is no authoritative remote result, so the client can fall back locally. |
| `64`                 | Usage error.                                                                                                                                   |
| `124`                | Ran and timed out; stderr contains `sandbox-exec: <argv0> timed out after <s>s`. This is final.                                                |

The client can be disabled by a `remote-heavy.disabled` file in its state directory or by `PENUMBRA_REMOTE_HEAVY=0`. Both produce exit code `75` and `DEFER disabled`. The SDK never reads environment variables, so the embedder must wire `PENUMBRA_REMOTE_HEAVY=0` itself; see [`docs/embedding.md`](./docs/embedding.md). An informational `llamactl sandbox: CACHE_HIT 1|0` line may also be emitted.

`penumbra` reads the CLI exit code: `75` falls back locally under its heavy-job gate; check results `0`, `1`, and `2` are final and never retried. At first cutover, `tsc -b` stays on the local fallback.

## Control and data planes

The draft sandbox v1 contract separates lease control from workspace and execution traffic.

| Plane   | Protocol                                                                                                     | Surface                                                                                                                                                 |
| ------- | ------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Control | tRPC v11 HTTP RPC over server-authenticated, SPKI-pinned HTTPS with `Authorization: Bearer`                  | `sandbox.offer`, `sandbox.acquire`, `sandbox.renew`, `sandbox.release`, `sandbox.list`, tracked-SSE `sandbox.events`, and operator-only `sandbox.drain` |
| Data    | Protocol v3 over SSH exec, using a forced command on a dedicated account with OpenSSH `restrict` and `from=` | `hello`, `version`, `probe`, `sync-plan`, `sync-apply`, `prepare`, `exec`, `run`, `signal`, `git-in`, `sync-out`, `fs`, `attach`, and `gc`              |

`version` and `run` alias `hello` and `exec`. Each data-plane verb uses one SSH exec. The exec token is sent only in the first stdin line. An exec requires both the restricted SSH key and a live lease token.

The node implements `hello`, `version`, `probe`, `sync-plan`, `sync-apply`, `prepare`, `exec`, `run`, `signal`, `git-in`, and `gc` today. `signal` and `git-in` are off by default. `signal` needs `execSignals: true` in the Linux backend options and is offered only for kinds whose invocations run in their own cgroup leaf, not `check` or `build`; `git-in` needs `gitIn: "on"` in the node dependencies and `gitImport: true` in the Linux backend options. Both must also be listed in `describeDataPlane(...).implementedVerbs` and granted for the lease's kind; see [`docs/embedding.md`](./docs/embedding.md) and the operator guide's [Git-in import](./docs/operator-guide.md#git-in-import). It rejects `sync-out` (#123), `fs` (#126), and `attach` (#127), which are planned.

Workspace sync compares manifests. Unchanged workspaces need no transfers; a one-file edit sends only that file. `sync-apply` is capped at 512 MiB. A prepared-dependency cache hit skips reinstalling.

Dependency prepare requires a root text `bun.lock`; a binary-only `bun.lockb` is rejected in v1. An opt-in `registry` fetch runs in a separate short-lived rootless Podman unit with `--network=none`, after all lease processes are killed. It reaches only node-configured registries through a node-side egress proxy. The lease itself never gets network access, and dependency trees are read-only to the sandbox.

## Admission

The node owns acquire queueing and priority. An offer reports a pool (`memGiB`, `cpuQuotaPct`, and `slots`) and host gates. The contract's refusal reasons are:

`SandboxDisabled`, `KindNotOffered`, `ClassUnknown`, `FlavourUnavailable`, `ToolchainMissing`, `PoolMemoryExhausted`, `CpuQuotaExhausted`, `ConcurrencyCap`, `HostMemoryHeadroomLow`, `LoadHigh`, `SwapHigh`, `DiskLow`, `InodesLow`, `OnBattery`, `ThermalHigh`, `InferenceGuardClosed`, `ClientQuotaExceeded`, and `Draining`. `ContractMismatch` is client-only.

The Linux probe reports `storageLimit` as `enforced`, `separated`, or `unenforced`. With `storageIsolation: "required"` it refuses a layout where workspaces share a filesystem with the Podman storage root; see [`docs/storage-isolation.md`](./docs/storage-isolation.md) for XFS/ext4 project quotas. Per-lease limits are built. A class that sets `diskGiB` or `inodes` caps the sandbox's `/tmp` and `/home/sandbox` tmpfs mounts (`size=` and `nr_inodes=`) and bounds workspace sync; a class that sets neither keeps the runtime's default tmpfs size. Per-lease project quotas on the workspace are opt-in: configure the `workspaceSlots` pool in the Linux backend options, one provisioned slot directory with its own project quota per lease (see [Workspace slots](./docs/storage-isolation.md#workspace-slots) and [Tmpfs mounts](./docs/storage-isolation.md#tmpfs-mounts)).

## Embedding

An embedder chooses backends with `backendsForPlatform(platform, linuxOptions)` or `hostBackends(linuxOptions)` from `@cell/backends`. Linux requires a digest-pinned `imageAllowlist` and an `envAllowlist`.

Create the node service with `await createNodeService(deps)` from `@cell/node`. It resolves to `{ control: ControlPlane; handle(input): Promise<number>; close(): Promise<void> }`. Bind tRPC procedures to `control.offer`, `acquire`, `renew`, `release`, `list`, `drain`, and `events`. Call `service.control.sweep()` every second and monitor that loop: expiry takes effect there. `service.control.preempt(leaseId)` is a trusted in-process call and must not be exposed to clients.

A client constructs dependencies with `createClientDependencies({...})` and invokes `runClient(argv, deps)` for the CLI-compatible exit code or `runClientOutcome(argv, deps)` for the same run as a structured result. See [`docs/embedding.md`](./docs/embedding.md) for the full wiring.

Cell packages are unpublished. Consumers vendor a snapshot of an exact commit and verify it in consumer CI:

```bash
# Export a snapshot at an exact commit.
bun scripts/export-snapshot.ts export --out <snapshot-dir> --commit <cell-sha>

# Verify the snapshot from its directory in consumer CI.
bun verify-snapshot.ts . --commit <cell-sha> --tree-digest <tree-digest>
```

To check that a vendored snapshot matches the cell commit it records, and how far that commit is behind, run `bun scripts/snapshot-check.ts reproduce <snapshot-dir>` and `bun scripts/snapshot-check.ts staleness <snapshot-dir> [--ref <rev>] [--json]` from a cell checkout; see [Reproducing a snapshot and checking its age](./docs/embedding.md#reproducing-a-snapshot-and-checking-its-age).

To see what a pin change would bring in, compare two commits with `bun scripts/snapshot-impact.ts compare <base-sha> <head-sha> [--json]`. It classifies each changed snapshot path by package and impact level; see [Comparing two snapshots](./docs/embedding.md#comparing-two-snapshots). The level does not show whether the contract changed; [Checking the contract effect](./docs/embedding.md#checking-the-contract-effect) lists the read-only checks.

The snapshot contains `cell-snapshot.json` (schema `cell-snapshot/v1`), `verify-snapshot.ts`, `LICENSE`, `images/Containerfile`, the runtime packages `@cell/backends`, `@cell/contract`, `@cell/executor`, `@cell/node`, and `@cell/sdk`, plus `packages/contract/fixtures/sandbox-v1/exit-table.json` and the Linux backend's seccomp profiles with their licence and notice under `packages/backends/fixtures/seccomp/`. It excludes `@cell/conformance`. Consumers pin Bun 1.4.3 and `zod` exactly 4.6.7.

The sandbox image in `images/Containerfile` is based on digest-pinned `oven/bun:1.4.3`, installs `ca-certificates` and `git`, and runs as `USER 1000:1000`.

## Backends

| Flavour           | Status                                                | Notes                                                                                |
| ----------------- | ----------------------------------------------------- | ------------------------------------------------------------------------------------ |
| `linux-container` | Built and tested with real-Podman CI on Ubuntu 24.04. | Uses rootless Podman.                                                                |
| `darwin-native`   | Planned; unavailable stub.                            | Seatbelt slot identities (#138).                                                     |
| `linux-guest`     | Planned; unavailable stub.                            | Apple container CLI, one VM per lease (#139); Lima/`podman-machine` fallback (#114). |
| `darwin-vm`       | Planned; unavailable stub.                            | `macos-ui` on Tart or Virtualization.framework (#140).                               |

The Linux backend requires cgroup v2 with `cpu`, `memory`, and `pids` delegated; `cgroup_manager = "systemd"` in `containers.conf`; and subuid/subgid ranges. `cgroupParentSlice` is optional. Units use `--network=none` and an allowlisted image digest. The container runs under a nonzero in-container UID mapped to a subordinate host UID, with no-new-privileges and all capabilities dropped. Release removes the container; node garbage collection manages the workspace.

The macOS flavours are `pendingBackend` stubs that probe unavailable and are never selected. Backend work is tracked in stage C5 (#171), with an ADR on realizing the macOS flavours (#111).

## Security

Everything inside a sandbox and everything it writes is untrusted. The node operator, executor, and a client holding a lease are trusted within their respective boundaries. The goal is to prevent sandboxed code from reading operator credentials or home, reaching the network unless its kind allows it, exceeding its limits, or affecting other sandboxes and host workloads.

The Linux backend exists but has not passed the pre-production security review (#62). Do not treat it as audited isolation; use trusted workloads only. Replacing the stale statement in `SECURITY.md` that no isolation backend is implemented is tracked in #166.

Contract invariants include:

- No credentials enter workspace or command data. Workspace sync uses a filename deny-list and a token-pattern content scan.
- Execution requires two factors: the restricted SSH key and a live lease token.
- The client credential is limited to `sandbox.*`.
- Secrets do not appear in logs or argv.
- Workspace access is confined without following symlinks.
- Write-back goes through the client.
- Lease processes are killed on release, expiry, or preemption.
- No lease process and no writable state outside the lease's own retained workspace survives into the next lease. Cross-lease workspace reuse (`workspaceReuse`, off by default) can hand that retained workspace to a later lease of the same client and kind, after revalidating it.
- Execution uses minimum privileges.

Report vulnerabilities privately through [GitHub Security Advisories](https://github.com/frozename/cell/security/advisories), not public issues. CI runs a Gitleaks full-history scan, `bun audit`, `bun run secrets:scan`, and the private-identifier scan; the pre-commit hook runs the credential and private-identifier scans on staged content.

## Development

Prerequisites are Bun 1.4.3, the only runtime, and Git. Gitleaks 8.30.1 is optional locally; `check:ci` requires it on `PATH` for the history scan.

```bash
bun install                                         # also installs git hooks (husky)
bun run check:ci                                    # blocking CI steps, in CI order
bun test ./packages/sdk/test/contract-match.test.ts # one test file; preferred while working
bun run test                                        # each test file in its own process
bun run typecheck                                   # root project and every package
bun run lint                                        # eslint, zero warnings
bun run format                                      # prettier --write
bun run secrets:scan                                # credential scan of tracked files
bun run private-identifiers:scan                    # private-identifier scan of tracked files
```

The `check` workflow runs on Ubuntu 24.04 and macOS 15. `bun run test` uses `scripts/test-each.ts` and skips `packages/backends/test/linux-real/` and `test/linux-real/`. Real-host suites run only in dedicated Linux CI steps after rootless Podman provisioning and an image build:

```bash
cd packages/backends && bun test ./test/linux-real/*.test.ts
cd test/linux-real && bun test ./node-e2e.test.ts
```

The end-to-end suite bounds the warm cell overhead p50 it measures on the shared runner: 1.5 s for a lease on a fresh workspace, and 2.0 s for a lease that adopts a retained workspace, whose `acquire` also launches the adopt helper. These bounds are coarse regression guards, not targets. The production figures in the published reports are stricter and are reported, not enforced, in CI. One more Podman launch costs about 0.1 s, less than the spread between two runners, so the reuse scenario also pins the Podman launch count of every verb of the lease; a change that adds or removes a launch on purpose updates that table in `test/e2e/reuse.ts`.

Every gate blocks; there are no advisory steps. Do not bypass hooks with `--no-verify`.

## Roadmap

These items are planned, not built:

- **Release R3 (#168).** Result file export (contract in #167, ADR 0008 and ADR 0013; node implementation pending) with `sync-out` write-back (#123); non-Git sync-in; and the Linux-host deployment gate (#166) with security review #62.
- **Stage C3 interactive workspaces (#169).** `terminal` and `scratch` with PTY attach (#125 terminal kind, #126 read-only `fs`, #127 attach v1, and #128 v2 interactive sessions; the `signal` verb and the hardened `git-in` import are built and off by default); lease survival across restart; and agent leases (`agent` kind v2 design #129 with a brokered inference endpoint).
- **Stage C4 (#170).** Enforced egress allowlist and preview port forwarding. Non-`none` runtime networks are refused today.
- **Stage C5 (#171).** macOS backends (#138, #139, #140, and #111).
- **Remote build class (#137).** Running `tsc -b` remotely behind a discard overlay and its own shadow gate.
- **Standalone embedder (#136).** `@cell/standalone`.
- **SDK multi-node candidate loop (#131).**
- **Control client for offer, list, and events (#132).**
- **Behavioural conformance suite (#121).**
- **gVisor (`runsc`) overhead measurement, and seccomp profiles on by default (#81).** The per-kind profiles and the runtime option are built and opt-in.
- **Automatic class selection (#135).**
- **Hermetic check-result cache (#134).**
- **Per-client CAS (#133).**

## Documentation

- [`docs/product.md`](./docs/product.md) — what `cell` is and is not.
- [`docs/architecture.md`](./docs/architecture.md) — layers, packages, and allowed dependencies.
- [`docs/contracts/sandbox-v1.md`](./docs/contracts/sandbox-v1.md) — draft v1 control plane, data plane, CLI exit contract, and security invariants.
- [`docs/contracts/README.md`](./docs/contracts/README.md) — contract versioning policy.
- [`docs/embedding.md`](./docs/embedding.md) — node and client wiring, credentials, garbage collection, and vendoring.
- [`docs/operator-guide.md`](./docs/operator-guide.md) — installing, configuring, upgrading, and rolling back a node; disk bounds, credential rotation, health, and the snapshot.
- [`docs/embedders/llamactl-placement-v1.md`](./docs/embedders/llamactl-placement-v1.md) — non-normative `llamactl` placement profile.
- [`docs/runbooks/rollback-and-dr.md`](./docs/runbooks/rollback-and-dr.md) — rollback and disaster-recovery drill and incident procedures.
- [`docs/storage-isolation.md`](./docs/storage-isolation.md) — Linux backend storage layout and project quotas.
- [`docs/adr/`](./docs/adr/) — architecture decision records.
- [`packages/backends/README.md`](./packages/backends/README.md) — rootless Podman setup.
- [`examples/embedder/README.md`](./examples/embedder/README.md) — in-process Linux example.
- [`AGENTS.md`](./AGENTS.md) — repository rules.
- [`CONTRIBUTING.md`](./CONTRIBUTING.md) — setup, gates, and hooks.
- [`SECURITY.md`](./SECURITY.md) — security reporting and posture.

ADR topics include recording architecture decisions (0001); Cell as a separate runtime, with `llamactl` embedding it and `penumbra` as a client (0002); the `darwin-native` v1 scope (0003, superseded in part by 0004); binding sandbox credentials to their node and audience (0004); v1 framing and the sandbox isolation baseline (0005); the v1 node service contract (0006); the Linux sandbox image and dependency prepare boundary (0007); exporting declared result files over the data plane (0008, superseded in part by 0013); and folding result export into the unpublished v1 contract, off by default (0013). Proposed ADRs cover optional exec phase timings in the RC trailer (0009), client selection of sandbox classes from rolling p95 metrics (0010), letting the workspace helper read content store files the node offers (0011), and generating MCP tool definitions from the contract schemas (0012).

## Family

- [penumbra](https://github.com/frozename/penumbra) — Cell client; owns the worktree of record, Git, and write-back.
- [llamactl](https://github.com/frozename/llamactl) — fleet embedder; composes `@cell/node` and owns transports, inventory, and placement.
- [sirius-gateway](https://github.com/frozename/sirius-gateway) — OpenAI-compatible AI gateway.
- [embersynth](https://github.com/frozename/embersynth) — local-first AI orchestration runtime.
- [nova](https://github.com/frozename/nova) — AI-provider contracts and MCP helpers.

## License

MIT. See [LICENSE](LICENSE).
