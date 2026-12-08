# Sandbox contract v1 (`sandbox-contract v1`)

Status: v1.

## 1. Purpose

llamactl nodes offer short-lived, isolated execution sandboxes ("leases") to clients on other machines. The first client is penumbra, which runs its heavy checks (`bun test`, typecheck, lint, later `build`) on a node instead of on the control machine. This document is the wire contract between the two: the control plane a client uses to get a lease, the data plane it uses to run work in it, and the exit and stderr contract of the client CLI that penumbra spawns.

The contract has three artefacts, all in this repository:

- this document, `docs/contracts/sandbox-v1.md`;
- the Zod schemas, `packages/core/src/sandbox/contract.ts`;
- the conformance fixture, `fixtures/sandbox-v1/exit-table.json`: one row per `(argv class, child behaviour) -> (rc, marker line, penumbra verdict)`.

## 2. Versioning rule

- The version string is `v1`. It appears as `contract: "v1"` in `sandbox.offer` and in the data-plane `hello` reply.
- Any change to a field, verb, refusal reason, exit code or marker line in this document is a **version bump** (`v2`). It must land with updated schemas, an updated fixture, and green conformance suites on **both** sides: llamactl's schema/CLI tests and penumbra's fixture-driven conformance test.
- A client and node that disagree on the version do not run work: the node refuses with `ContractMismatch` and the client exits 75 (`DEFER ContractMismatch`) and raises an alert.
- Additive changes that an old peer can ignore (a new optional response field) are still a bump; v1 has no "minor" level.

## 3. Control plane

tRPC on each node. Every procedure except `sandbox.drain` is accepted **only** with the sandbox client credential `SandboxClientClaimsV1`. That credential is modelled on the worker-RPC service credential, which is accepted on exactly one route. The operator bearer is never used by clients, and the client credential is accepted on no other route.

```ts
type SandboxKind = "check" | "build" | "terminal" | "agent" | "eval" | "service" | "scratch" | "macos-ui";
type Flavour = "linux-container" | "darwin-native" | "linux-guest" | "darwin-vm";

sandbox.offer   query    {}  -> { node, enabled, draining, os, arch, cpuCount, flavours: Flavour[],
                                  pool: { memGiB, usedGiB, cpuQuotaPct, slots{total,used} },
                                  host: { load1, swapPct, swapTrend, freeDiskGiB, freeInodesPct, onAc?, thermal? },
                                  guard: { state: "open"|"throttled"|"closed", probes: [{workload, value, ok}] },
                                  kinds: SandboxKind[], classes: SandboxClass[],
                                  toolchains: { bun: string[] /* probe-verified */ }, contract: "v1" }
sandbox.acquire mutation { client, kind, class, flavour?, tag, ttlS, priority: 0..3, preemptible,
                           requirements: { os?, bun?, repoKey? }, waitMs /* 0..30000 */ }
                -> { ok: true, leaseId, node, expiresAt, execToken, ssh: { host, user, hostKeyFingerprint },
                     workspaceKey, limits: { memGiB, cpuPct, pids, timeoutS, outputMaxBytes } }
                 | { ok: false, reason: SandboxRefusal, detail, retryAfterMs? }
sandbox.renew   mutation { leaseId, ttlS }  -> { expiresAt } | { ok: false, reason: "Expired" | "Unknown" }
sandbox.release mutation { leaseId, outcome?: { rc?, secs?, stage? } } -> { released: true }   // idempotent
sandbox.list    query    { client? } -> Lease[]
sandbox.events  subscription { sinceId? } -> SandboxEvent  // acquire|refuse|renew|release|expire|reap|preempt|oom
sandbox.drain   mutation { draining: boolean }   // operator bearer only
```

Notes:

- `waitMs` bounds how long `acquire` may queue. Clients running checks use a short wait (about 5 s).
- `sandbox.release` is idempotent. A lease that is neither renewed nor released expires at `expiresAt`; the node then kills the lease's process scope or group and keeps the workspace for reuse.
- A node too old to expose `sandbox.*` (tRPC `NOT_FOUND`) is treated by clients exactly like a `ContractMismatch` refusal: the node is skipped.

### 3.1 Refusal reasons

```ts
type SandboxRefusal =
  | "SandboxDisabled"
  | "KindNotOffered"
  | "ClassUnknown"
  | "FlavourUnavailable"
  | "ToolchainMissing"
  | "PoolExhausted"
  | "NoMemoryHeadroom"
  | "CpuSlotsExhausted"
  | "ConcurrencyCap"
  | "LoadHigh"
  | "SwapHigh"
  | "DiskLow"
  | "InodesLow"
  | "OnBattery"
  | "ThermalHigh"
  | "InferenceGuardClosed"
  | "ClientQuotaExceeded"
  | "Draining"
  | "ContractMismatch";
```

The set is closed in v1. A refusal is never an error for the client: it tries the next node, and if every node refuses it exits 75 with the refusal as the DEFER reason (section 5).

### 3.2 `execToken`

- HMAC-SHA256 under a per-node key over `{v:1, leaseId, node, client, kind, class, workspaceKey, exp}`.
- **Multi-use within the lease**: one job needs several data-plane verbs (`hello`, `sync-plan`, `sync-apply`, `prepare`, `exec`, ...).
- Every verb re-checks, in the node's lease store, that the lease row is `active` and unexpired. A token for a released, expired or reaped lease is rejected with `lease_invalid`.
- The token travels in the **first stdin JSON line** of each ssh exec, never in `SSH_ORIGINAL_COMMAND` or argv, so sshd logs cannot capture it.

## 4. Data plane

Protocol v3, a superset of testhost protocol 2. Transport: one ssh exec per verb, under a forced-command key restricted to the client host's addresses. The first stdin line is one JSON request carrying the `execToken`.

| verb         | in                                                               | out                                                                                                                      | phase |
| ------------ | ---------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ | ----- |
| `hello`      | token                                                            | `{protocol:3, contract:"v1", flavour, toolchains, root}`                                                                 | P3    |
| `sync-plan`  | manifest `[{path,size,mtime,mode,link?}]`                        | `{need, remove}`                                                                                                         | P3    |
| `sync-apply` | header + PAX tar                                                 | `{applied, bytes}`; the node re-validates the deny-list, symlinks and the 512 MiB cap                                    | P3    |
| `prepare`    | `{lockfileDigest, bun, gitContext}`                              | `{cacheKey, hit, secs}`; shared-lock warm path, bad-key TTL 600 s                                                        | P3    |
| `exec`       | `{argv, cwd, env(allowlisted), timeoutS, stdin, outputMaxBytes}` | streamed output, then `@@SANDBOX-RC <rc> <secs> <cpuS> <peakRssKiB>@@`; no marker = transport error; EOF kills the group | P3    |
| `signal`     | `{sig}`                                                          | ack (cancellation)                                                                                                       | P3    |
| `git-in`     | thin bundle (WIP commit via temporary `GIT_INDEX_FILE`)          | `{head}`                                                                                                                 | P7    |
| `sync-out`   | `{since}`                                                        | git bundle of new commits, or a patch for scratch; refusal list                                                          | P7    |
| `fs`         | `{op: read\|write\|stat\|list\|glob, path}`                      | JSON, confined to the workspace                                                                                          | P9    |
| `attach`     | `{argv, env}`                                                    | raw bidirectional stdio (ACP) or PTY                                                                                     | P9    |
| `gc`         | none                                                             | `{removed, bytes, inodes}`; liveness-first: never deletes a workspace held by an active lease                            | P3    |

"Phase" is the implementation phase that first ships the verb; a v1 node advertises only the verbs it implements, through `hello`.

### 4.1 Data-plane errors

```
@@SANDBOX-ERR <reject|unavailable|tool_missing|lease_invalid|quota|preempted> msg@@
```

with exit 65 or 69 from the ssh exec. These lines are between the node and the client CLI only. They never reach penumbra: the client maps each of them to a final rc or to 75 + DEFER (section 5).

### 4.2 `exec` result

- The `@@SANDBOX-RC …@@` trailer is the only proof that the check ran to completion. A stream that ends without it is a **transport error**, never a check result.
- Closing the exec channel (EOF) kills the job's process group.
- A timeout is enforced on the node: it kills the group at `timeoutS` and reports rc 124 plus the timeout line (section 5).

## 5. Client CLI exit and stderr contract

Penumbra spawns the client CLI and decides from its exit code and one marker line whether the check ran remotely (final result) or did not run (penumbra falls back to running it locally under its own heavy-job gate). This contract is byte-compatible with the existing testhost client, so penumbra's interpreter only has to accept the new marker prefixes.

```
llamactl sandbox run --worktree <abs> --cwd <rel> --class test|typecheck|lint|build --local defer --shadow never
                     [--timeout <s>] --tag <tag> -- <argv>
rc = the check's own rc (test {0,1}; typecheck/lint {0,1,2})
   | 75  + line "llamactl sandbox: DEFER <reason>"                 (did not run; any refusal or any pre-exec failure)
   | 64  usage
   | 124 + line "sandbox-exec: <argv0> timed out after <s>s"        (ran, timed out, final)
```

Rules:

1. **Marker lines go to stderr**, each on its own line starting at column 0. Penumbra's reconciler path reads stderr only; the terminal path reads combined output. A marker on stdout is invisible to the reconciler.
2. **Documented check codes.** `test`: {0, 1}. `typecheck`, `lint`: {0, 1, 2}. These mean "ran, final". A check failure is never retried.
3. **75 means did-not-run, always**, whatever the text. The DEFER line carries the reason: a `SandboxRefusal` value when every node refused, or one of `transport`, `preempted`, `client_error`, `ssh`, `disabled` for client-side and data-plane failures. Without a DEFER line penumbra still treats 75 as not run.
4. **64 means usage**, whatever the text: a penumbra or configuration bug. Penumbra warns and falls back locally.
5. **124 is a timeout only with the marker line.** 124 without `sandbox-exec: <argv0> timed out after` is an undocumented code.
6. **Any other code is undocumented** (for example 133 for a Bun crash, 137 for OOM, 128+n for signal deaths, 2 for the `test` class). Penumbra treats it as `unexpected_exit:<rc>` and falls back locally. Nodes and clients must not rely on any other code meaning "ran".
7. **The client never crashes into a check code.** The client is a Bun program; an uncaught exception would make Bun exit 1, which penumbra would read as a `test`/`lint` failure. The client must catch every internal error at the top level and exit 75 with `llamactl sandbox: DEFER client_error`. (The testhost interpreter's Python traceback heuristics do not apply to the Bun client.)
8. **Marker lines count only with their code.** A DEFER line with rc 1 is check output; a timeout line with rc 0 is check output.
9. **Kill switches** honoured by the client (`~/.penumbra/remote-heavy.disabled`, `PENUMBRA_REMOTE_HEAVY=0`) produce 75 + `DEFER disabled`.

Failure to verdict summary:

| failure                                         | client behaviour                                                                         | penumbra sees                          |
| ----------------------------------------------- | ---------------------------------------------------------------------------------------- | -------------------------------------- |
| no node offers the kind, or every node refuses  | DEFER `<refusal>`                                                                        | 75 -> local fallback                   |
| node too old (no `sandbox.*`) or contract drift | node skipped; `ContractMismatch`                                                         | 75 if no other node (+ alert on drift) |
| ssh, key or host-key failure before exec        | node marked down 60 s, next node                                                         | 75 if none                             |
| transport drop during exec (no `@@SANDBOX-RC`)  | node marked down; at most one rerun on another node (flag-gated), else DEFER `transport` | final rc or 75                         |
| check fails                                     | final, never retried                                                                     | 1 / 2                                  |
| timeout                                         | node kills the group, client prints the timeout line                                     | 124 + line                             |
| preempted (guard closed or operator)            | re-place once (flag), else DEFER `preempted`                                             | 75                                     |
| OOM                                             | podman 137 / watchdog                                                                    | `unexpected_exit:137` -> local         |
| disk or inodes low                              | `DiskLow` / `InodesLow` refusal                                                          | 75                                     |
| inference guard closed                          | `InferenceGuardClosed` refusal                                                           | 75                                     |

Penumbra-side outcomes decided before the exit code is read (client disabled in config, client binary missing, client killed by a signal, penumbra's own deadline, abort) are penumbra's business and are listed in the fixture as `verify_via: "runner"` rows for completeness.

## 6. Security invariants

These hold in every phase and every flavour; a change that breaks one is not a v1 change.

1. **No secret leaves the client host.** The `exec` env is an allowlist, re-checked on the node. Sync applies a path deny-list (`.env* *.pem id_* .npmrc credentials* .netrc`) on both sides plus a content scan for token prefixes (`ll_agt_`, `ghp_`, `gho_`, `sk-`).
2. **Exec needs two factors**: the forced-command ssh key restricted to the client host's addresses, and a live lease token.
3. **The client credential is `sandbox.*` only.** It cannot call workload or model-host procedures, whose free-form binaries amount to remote code execution. The operator bearer is never given to clients; `sandbox.drain` is operator-only.
4. **The token never appears in logs or argv**: it is sent on stdin, re-validated per verb against the lease store, and dies with the lease.
5. **Sandboxes never see** the operator's HOME, the llamactl kubeconfig, penumbra tokens, gh/git credentials or ssh keys.
6. **Workspace confinement.** `sync-apply` re-validates paths and symlinks and enforces the 512 MiB cap; `fs` is confined to the workspace; `gc` never deletes a workspace held by an active lease.
7. **Write-back only through the client**: paths inside the worktree, never `.git/`, base-hash checked, hooks never run.
8. **Network by kind.** `check`, `build` and `terminal` have no network (Linux: `--network=none`; macOS native: Seatbelt, loopback only and never to the host's service ports). Brokered and open network are separate kinds with their own credentials and are out of scope for the `check` kind.
