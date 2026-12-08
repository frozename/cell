# Sandbox contract v1 (`sandbox-contract v1`)

Status: draft v1, pending contract schemas and passing conformance suites.

## 1. Purpose

cell nodes offer short-lived, isolated execution sandboxes ("leases"). llamactl embeds cell and adds fleet admission. penumbra, the first client, runs heavy checks on a node and retains the worktree of record. This contract covers lease control, data-plane execution and the exit and stderr interface of the client CLI that penumbra spawns.

This document and the frozen [exit-table fixture](../../packages/contract/fixtures/sandbox-v1/exit-table.json) specify the draft. The fixture records CLI and interpreter cases with their exit codes, marker lines and penumbra verdicts. [`packages/contract`](../../packages/contract) contains the version and flavour constants and their guards. The wire types, schemas and implementation conformance suite have not landed.

## 2. Versioning rule

- The version string is `v1`. It appears as `contract: "v1"` in `sandbox.offer` and in the data-plane `hello` reply.
- Once v1 is published, changing a defined field, verb, refusal reason, exit code or marker line requires a new version (`v2`), updated schemas and fixtures, and green conformance suites on both sides. Participants pin an exact version. See the [versioning policy](README.md).
- A client and node that disagree on the contract do not run work. The client skips that node, raises an alert and records `ContractMismatch` for the CLI's final DEFER selection in section 4.7.
- For `sandbox.offer` and `hello` (or its `version` alias), first decode enough of the reply to read `contract` and, for `hello`/`version`, `protocol`, without applying the expected version's schema or rejecting other fields. Compare the version values before strict parsing. A well-formed but unsupported version is `ContractMismatch`. A missing, malformed or duplicate version field, or a reply that fails strict parsing after the versions match, is a protocol failure (`transport`).
- Additive changes that an old peer can ignore are still a bump. v1 has no minor level.

## 3. Control plane

tRPC on each node, over server-authenticated HTTPS. Before sending a credential, the caller verifies the certificate chain and server name and matches the leaf public key to a trusted TLS pin provisioned for that node. No plaintext or unpinned fallback. Carry the credential in `Authorization: Bearer <token>` on every request, including subscription establishment and reconnects, never in a URL. `sandbox.events` uses [tRPC server-sent events](https://trpc.io/docs/client/links/httpSubscriptionLink) over an HTTPS GET (`text/event-stream`). Every procedure except `sandbox.drain` requires the sandbox client credential. Only the operator bearer can call `sandbox.drain`, and the operator bearer is never used by clients.

Unless specified otherwise, fields are required, `?` means absent or present with the stated type (not `null`), and enums are closed. Numbers must be finite, integer fields must be JSON safe integers and identifiers are nonempty, case-sensitive opaque strings. `EpochS` is an integer Unix timestamp in UTC seconds. An expiry is exclusive. Durations use seconds unless a field ends in `Ms`.

### 3.1 Classes and limits

```ts
type SandboxKind =
  "check" | "build" | "terminal" | "agent" | "eval" | "service" | "scratch" | "macos-ui";
type Flavour = "linux-container" | "darwin-native" | "linux-guest" | "darwin-vm";
type Resources = {
  memGiB: number; // positive, in 2^30 bytes
  cpuPct: number; // positive integer; 100 is one logical CPU
  pids: number; // positive integer; max tasks in the sandbox
  timeoutS: number; // positive integer; max wall-clock seconds per run
  outputMaxBytes: number; // positive integer; combined stdout and stderr payload cap per run
};
type NetworkPolicy = {
  runtime: "none" | "brokered" | "lease-private" | "open";
  prepare: "none" | "registry";
};
type SandboxClass = {
  id: string; // value of acquire.class, unique within this node's offer
  kind: SandboxKind;
  flavours: [Flavour, ...Flavour[]]; // no duplicates; only flavours offered by this node
  limits: Resources;
  maxTtlS: number; // positive integer; max total seconds from the original grant
  idleTtlS?: number; // positive integer <= maxTtlS, scratch only
  network: NetworkPolicy;
};
```

A class is for one kind. Nodes can omit catalogue entries, advertise additional size classes within the same kind policy and offer a subset of the listed flavours. They must not widen the kind's allowed flavours or network policy. If the backend cannot enforce the selected policy, it must refuse instead of substituting weaker isolation. The granted `limits` are no larger than the class limits.

| Kind       | Allowed flavours                   | Runtime network          | Size guidance (GiB / cpuPct) | Lease bound                          |
| ---------- | ---------------------------------- | ------------------------ | ---------------------------- | ------------------------------------ |
| `check`    | `linux-container`, `darwin-native` | `none`                   | `check-m` 6 / 200            | At most 900 s                        |
| `build`    | `linux-container`, `darwin-native` | `none`                   | `build-m` 8 / 400            | At most 1800 s                       |
| `terminal` | `linux-container`, `linux-guest`   | `none`                   | `term-s` 4 / 100             | At most class `timeoutS + 60` s      |
| `agent`    | `linux-container`, `linux-guest`   | `brokered`               | `agent-m` 6–8 / 200          | At most 3600 s                       |
| `eval`     | `linux-container`                  | `brokered`               | `l` 12 / 400                 | At most 7200 s                       |
| `service`  | `linux-container`                  | `lease-private`          | `svc-s` 2 / 100              | At most 14400 s                      |
| `scratch`  | `linux-container`                  | `none`, or opt-in `open` | `s` 3 / 100                  | At most 1800 s idle and 7200 s total |
| `macos-ui` | `darwin-vm`                        | `brokered`               | 8 or more / 400              | At most 7200 s                       |

The table records policy bounds, not availability. The service and brokered rows are reserved and must not be offered in v1 (section 7). Every advertised class publishes exact numeric limits, not ranges. The node sets `pids`, `timeoutS` and `outputMaxBytes` explicitly. A scratch class requires `idleTtlS`. Idle time starts at grant or the last completion of a successful workspace or execution verb, whichever is later. An in-progress workspace or execution verb is not idle. Handshake, probe, signal, GC and renewal do not reset idle time.

- `none` denies external network. Private loopback is allowed. Native Seatbelt loopback must not reach host services, in accordance with [ADR 0003](../adr/0003-darwin-native-runs-check-and-build-only.md) and section 6.
- `brokered` permits only lease-scoped model and tool endpoints. The broker enforces the lease's allowed aliases and capabilities and keeps its credentials outside the sandbox. It does not provide arbitrary IP egress.
- `lease-private` permits traffic only among services in the same lease, or an operator-defined group of leases belonging to the same client. No host or external routes are allowed.
- `open` permits public internet egress from an isolated network, never host networking or access to host-local services. Deny RFC 1918 private, CGNAT, link-local, IPv6 ULA, loopback and tailnet ranges. Enforce the deny rules on the actual destination of every connection, including after name resolution and for IPv4-mapped addresses. Only a scratch class may request it, and the operator must explicitly approve that lease before grant. No client field overrides the class policy.
- `registry` is a separate opt-in for the cold dependency fetch in `prepare`. It permits only node-configured package registries during fetch, with no repository code or lifecycle scripts running in that step. No fetch access persists into `exec`, `run` or `attach`.
- `darwin-native` must isolate leases from one another, including concurrent slots and slot reuse. Require a separate sandbox identity or per-slot Seatbelt confinement that denies access to other leases' data and processes. A shared sandbox user alone is insufficient.

### 3.2 Client credential

```ts
type SandboxClientProcedure =
  | "sandbox.offer"
  | "sandbox.acquire"
  | "sandbox.renew"
  | "sandbox.release"
  | "sandbox.list"
  | "sandbox.events";
type SandboxClientClaimsV1 = {
  v: 1;
  iss: string; // configured control-credential issuer
  aud: "cell:sandbox-control";
  node: string; // exactly one node ID, equal to offer.node
  client: string; // authenticated client ID
  verbs: [SandboxClientProcedure, ...SandboxClientProcedure[]]; // unique, no wildcards
  iat: EpochS;
  exp: EpochS; // 0 < exp - iat <= 900
};
```

The token is an opaque bearer to the client. The node must verify a signature or MAC covering every claim with the key and algorithm configured for that issuer and audience. It must not obtain trust from an unverified header or accept unsigned tokens. Issuer configuration binds each key to the client IDs and nodes it may assert. Verify the claims and require `iat <= now < exp` on establishment and each call. End an event subscription no later than credential expiry. Verification rules are normative, but the control credential's encoding, key distribution and issuance are deployment configuration.

Bad signature, claims, time, audience, issuer or node yields tRPC `UNAUTHORIZED`. A valid credential missing the procedure's grant yields `FORBIDDEN`. A credential allows only the listed control procedures on that node. It is not itself bound to a lease and grants no SSH/data-plane access. `acquire.client` and an explicit `list.client` must equal the authenticated client or the node returns `FORBIDDEN`. Lease operations and event visibility are limited to that client's leases and refusals. Looking up another client's lease is indistinguishable from looking up a nonexistent lease.

### 3.3 Lease procedures

```ts
type Toolchains = { bun: string[] }; // unique, exact, probe-verified versions
type SandboxOffer = {
  node: string;
  enabled: boolean;
  draining: boolean;
  os: "linux" | "darwin"; // host OS
  arch: string; // host architecture name
  cpuCount: number; // positive integer logical CPUs
  flavours: Flavour[];
  pool: {
    memGiB: number;
    usedGiB: number;
    cpuQuotaPct: number; // units as in Resources; zero may indicate no pool
    slots: { total: number; used: number }; // nonnegative integers
  };
  host: {
    load1: number; // one-minute load average
    swapPct: number; // percent used, 0..100
    swapTrend: "falling" | "steady" | "rising";
    freeDiskGiB: number;
    freeInodesPct: number; // percent free, 0..100
    onAc?: boolean;
    thermal?: "nominal" | "fair" | "serious" | "critical";
  };
  guard: {
    state: "open" | "throttled" | "closed";
    probes: { workload: string; value: number; ok: boolean }[]; // value: measured / reference
  };
  kinds: SandboxKind[];
  classes: SandboxClass[];
  toolchains: Toolchains;
  contract: "v1";
};
type AcquireRequest = {
  client: string;
  kind: SandboxKind;
  class: string;
  flavour?: Flavour;
  tag: string;
  ttlS: number; // positive integer
  priority: 0 | 1 | 2 | 3; // 3 is highest
  preemptible: boolean;
  requirements: {
    os?: "linux" | "darwin"; // sandbox OS, not necessarily the host OS
    bun?: string; // exact Bun version
    repoKey?: string; // opaque repository/cache namespace, not a path
  };
  waitMs: number; // integer 0..30000
};
type AcquireResponse =
  | {
      ok: true;
      leaseId: string;
      node: string;
      expiresAt: EpochS;
      execToken: string;
      kind: SandboxKind;
      class: string;
      flavour: Flavour;
      ssh: { host: string; port: number; user: string; hostKeyFingerprint: string };
      workspaceKey: string;
      limits: Resources;
    }
  | { ok: false; reason: NodeSandboxRefusal; detail: string; retryAfterMs?: number };
type LeaseOutcome = { rc?: number; secs?: number; stage?: DataPlaneVerb };
type Lease = {
  leaseId: string;
  node: string;
  client: string;
  kind: SandboxKind;
  class: string;
  flavour: Flavour;
  tag: string;
  workspaceKey: string;
  limits: Resources;
  createdAt: EpochS;
  expiresAt: EpochS;
  preemptible: boolean;
  state: "active" | "released" | "expired" | "preempted";
};
type SandboxEvent = { id: string; at: EpochS; node: string; client: string } & (
  | { type: "refuse"; reason: NodeSandboxRefusal }
  | { type: "acquire" | "renew"; leaseId: string; expiresAt: EpochS }
  | { type: "release" | "expire" | "reap" | "preempt" | "oom"; leaseId: string }
);
type ControlProcedures = {
  "sandbox.offer": { request: Record<string, never>; response: SandboxOffer };
  "sandbox.acquire": { request: AcquireRequest; response: AcquireResponse };
  "sandbox.renew": {
    request: { leaseId: string; ttlS: number };
    response:
      | { ok: true; expiresAt: EpochS; execToken: string }
      | { ok: false; reason: "Expired" | "Unknown" };
  };
  "sandbox.release": {
    request: { leaseId: string; outcome?: LeaseOutcome };
    response: { released: true };
  };
  "sandbox.list": { request: { client?: string }; response: Lease[] };
  "sandbox.events": { request: { sinceId?: string }; event: SandboxEvent };
  "sandbox.drain": { request: { draining: boolean }; response: { draining: boolean } };
};
```

- `offer` and `list` are queries. `events` is a subscription. All other procedures are mutations. Malformed arguments return tRPC `BAD_REQUEST`. Refusal details are sanitized display text, and `retryAfterMs` is a nonnegative integer.
- All `SandboxOffer` numeric fields are nonnegative, with positive class limits, TTLs and `cpuCount` as specified. `cpuCount`, pool `cpuQuotaPct`, slot counts and the integer fields of `SandboxClass` and `Resources` are integers. GiB, load averages, guard probe values and host percentages may be fractional. `used` slots cannot exceed `total`. `flavours` and `kinds` contain no duplicates. `kinds` equals the set of `classes[].kind`.
- The Bun version grammar is exact SemVer 2.0.0 `major.minor.patch` with optional prerelease and build metadata, without a leading `v`, whitespace, ranges or wildcards. Compare the whole version string for equality. The same grammar applies to the version in acquire, probe and prepare requests.
- `waitMs` bounds acquire queue time. Omitted flavour means the node selects one allowed by the offered class, with no silent substitution for an explicit request. The success reply identifies the granted kind, class ID and flavour. The SSH port is an integer in 1..65535. Match the SSH server's host key before authenticating over SSH to the fingerprint in the reply received over the server-authenticated control channel. `hostKeyFingerprint` is the OpenSSH form `SHA256:<base64>` (standard base64 without padding, encoding the SHA-256 digest of the SSH public key blob).
- The node sets `preemptible` to true for `check`, `build` and `scratch`, false for other kinds, regardless of the caller's hint. Effective priority is the lower of the request and the node's configured cap for the client, defaulting to 0 if no cap is configured.
- Acquire sets `expiresAt` to grant time plus the lesser of `ttlS` and the class cap. `sandbox.renew` on an active lease sets expiry to the later of the existing expiry and `now + ttlS`, capped at `createdAt + maxTtlS`. It returns the corresponding signed token atomically with the expiry. `Unknown` means the lease is not visible to the caller. `Expired` means a visible lease is no longer active, including release and preemption. Renewal does not change the class, grants or workspace.
- `sandbox.release` is idempotent and returns the same response even for absent or unowned leases, without acting on others' leases. Release, expiry and preemption kill the lease's processes. The node retains the workspace for reuse subject to GC. `outcome` is advisory only. Its `rc` is an integer and `secs` is a nonnegative duration.
- `list` returns retained leases owned by the caller, including terminal states, never tokens. `events` emits matching events in node order, starting strictly after the supplied cursor or with new events if omitted. A cursor not retained and visible to that caller returns `BAD_REQUEST`. Drain stops new grants (`Draining`) without releasing active leases.
- tRPC `NOT_FOUND` for a node too old to expose `sandbox.*` is treated as `ContractMismatch`: skip that node.

### 3.4 Refusal reasons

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
type NodeSandboxRefusal = Exclude<SandboxRefusal, "ContractMismatch">;
```

The set is closed in v1. `ContractMismatch` is synthesized by the client only. A v1 node never returns it in `AcquireResponse` or emits it in a refusal event. The client uses the retry and DEFER rules in section 4.7.

Apply the following acquire rules after request validation and authentication. Evaluate kind, class, flavour and toolchain eligibility in that order. Immediate eligibility failures do not enter the queue.

| Acquire condition                                                                 | `SandboxRefusal` or grant action                                               |
| --------------------------------------------------------------------------------- | ------------------------------------------------------------------------------ |
| Kind not offered (including reserved kinds)                                       | `KindNotOffered`                                                               |
| Kind is offered, but class is unknown or belongs to a different kind              | `ClassUnknown`                                                                 |
| Explicit flavour not available for the class, or no class flavour is available    | `FlavourUnavailable`                                                           |
| No eligible flavour runs the requested sandbox `requirements.os`                  | `FlavourUnavailable`                                                           |
| No remaining flavour has the exact requested `requirements.bun`                   | `ToolchainMissing`                                                             |
| `open` class requested without operator approval for this lease                   | `ClientQuotaExceeded`                                                          |
| `waitMs` elapsed without a grant (or immediate admission failed with `waitMs: 0`) | Last applicable admission refusal, or `PoolExhausted` if none is more specific |
| `ttlS` exceeds `maxTtlS`                                                          | No refusal for TTL alone. Clamp to `maxTtlS` on grant.                         |

### 3.5 Lease-bound `execToken`

```ts
type SandboxExecClaimsV1 = {
  v: 1;
  aud: "cell:sandbox-exec";
  node: string;
  leaseId: string;
  client: string;
  kind: SandboxKind;
  class: string;
  workspaceKey: string;
  verbs: [DataPlaneVerb, ...DataPlaneVerb[]]; // unique, explicit wire names
  exp: EpochS;
};
```

The issuer sets `exp` to the `expiresAt` returned with the token and authenticates every claim with HMAC-SHA256 and a dedicated per-node exec key. The token is two unpadded base64url segments separated by `.`: first the UTF-8 JSON claims object, then the raw MAC over the ASCII first segment. Verify the MAC in constant time before trusting claims. Key management is outside the contract. The token is not an operator or control-plane credential.

Lease IDs are unpredictable, with at least 128 bits from a cryptographically secure random generator. A node must never reuse a lease ID under the same exec key, including after restart or GC. If the node cannot preserve non-reuse across a restart, it must rotate the exec key and stop accepting the old one before issuing leases.

The client must present both the authorized forced-command SSH key for its identity and the token. For **every** data-plane verb (including discovery), match the audience, node and authenticated SSH client identity and compare the lease identity, owner, kind, class and workspace with the node's live lease. The requested wire verb must be in both the signed grant and the live grant. A token is multi-use only while `now < min(exp, lease.expiresAt)` and the lease remains active. A renewed lease never revives an expired token. The old token remains usable only until its own expiry and only while the lease is active. An operation already admitted is bounded by the current lease lifetime and its own timeout, not by the original token expiry.

Grant only the wire verbs the node implements for that class and client. Grant `hello` and `version` together, and `exec` and `run` together when execution is supported. Select from the kind policy below, never from client-supplied verb lists. `gc` additionally requires an explicit node-side maintenance grant for the client, checked on each call.

## 4. Data plane (protocol v3)

One SSH exec per verb. The authorized key uses OpenSSH `restrict` (no port, agent or X11 forwarding, no PTY, no user rc), `from=` for approved client addresses and the forced command, on a dedicated data-plane account. The SSH command is exactly the verb name, with no arguments. Send the token only in the first stdin line, never in the SSH command, argv, child stdin or logs.

```ts
type DataPlaneVerb =
  | "hello"
  | "version"
  | "probe"
  | "sync-plan"
  | "sync-apply"
  | "prepare"
  | "exec"
  | "run"
  | "signal"
  | "git-in"
  | "sync-out"
  | "fs"
  | "attach"
  | "gc";
type Request<V extends DataPlaneVerb, Args = Record<string, never>> = {
  verb: V;
  execToken: string;
  args: Args;
};
```

The first line is one UTF-8 JSON object terminated by LF. Its verb must match the SSH command. A JSON header or structured reply line is at most 16777216 bytes, excluding LF. Reject duplicate or unknown fields (except keys of maps), unexpected bodies and invalid encoding before mutation. A structured reply is one UTF-8 JSON line on stdout and SSH exit 0. The only structured replies with byte bodies are identified below. Body lengths count raw bytes, not JSON or base64. For a request with a finite binary body, write exactly the declared bytes after the LF and then close the write half. No-body, non-streaming requests close the write half after the LF. Streaming requests follow section 4.4. Any missing, malformed or incomplete reply is not a successful operation.

All file paths are workspace-relative UTF-8 POSIX paths with no leading slash, backslash, empty, `.` or `..` component, or NUL. Only a cwd or directory base may be exactly `.` to select the workspace root. Nodes resolve every workspace path component by component from an open handle on the workspace root, without following symlinks (for example Linux `openat2` with `RESOLVE_BENEATH | RESOLVE_NO_SYMLINKS | RESOLVE_NO_MAGICLINKS`, or macOS handle-relative operations with `O_NOFOLLOW_ANY`), or perform the operation inside the lease isolation as the sandbox identity. A check on a path string followed by a separate open is non-conforming. Tar extraction and GC never follow symlinks while creating or deleting entries.

Digests are 64 lowercase hex characters (SHA-256). Base64 byte strings use the standard alphabet with padding. The sync and import/export body and expanded file contents are each limited to 536870912 bytes (512 MiB), or less under node quotas. Bind all state to the authenticated lease and use exclusive workspace access for mutation. Refuse a conflicting live operation as `unavailable`.

Discovery, execution and cancellation are common to all offered kinds. The table lists the additional verbs eligible for grants. Reserved rows are not available in v1 (section 7). An implementation need not ship all optional verbs at once. A node must not offer a kind before it can provision a workspace and run it within its policy.

| Kind                                 | Workspace and dependency verbs       | Additional verbs           |
| ------------------------------------ | ------------------------------------ | -------------------------- |
| `check`, `build`, `eval`, `macos-ui` | `sync-plan`, `sync-apply`, `prepare` | None                       |
| `terminal`                           | `git-in`, `prepare`                  | `sync-out`                 |
| `agent`                              | `git-in`, `prepare`                  | `sync-out`, `fs`, `attach` |
| `scratch`                            | `git-in`, `prepare`                  | `sync-out`                 |
| `service`                            | None (node-provisioned image)        | None                       |

`gc` is governed by the separate maintenance grant regardless of kind. A workspace is ready after a successful import or apply, or if the node provided a ready isolated workspace at grant (for example an empty scratch workspace). `workspaceKey` and all workspace reuse are scoped to the same client and kind. Revalidate a workspace before reuse. Except for discovery, sync/import, signal and GC, a verb against an unready workspace returns `unavailable`.

### 4.1 Discovery

```ts
type HelloRequest = Request<"hello" | "version">;
type HelloResponse = {
  protocol: 3;
  contract: "v1";
  flavour: Flavour;
  toolchains: Toolchains;
  root: string; // absolute path as seen inside the sandbox, not a host path
  verbs: DataPlaneVerb[]; // unique, intersection of implemented and authorized verbs
};
type ProbeRequest = Request<"probe", { bun?: string }>;
type ProbeResponse = { flavour: Flavour; toolchains: Toolchains };
```

`version` is an alias for `hello`. A client starts with either and validates both versions before any other verb, using the detection order in section 2. `probe` is a read-only readiness check of the leased backend and its toolchain. It takes no argv. If a Bun version is supplied, verify it inside the selected flavour and return `tool_missing` if absent. If the backend cannot serve the lease, return `unavailable`. Otherwise the structured response means ready, and lists verified tools only. Acquisition, renewal, release and lease listing are control procedures, not SSH verbs.

### 4.2 Workspace delta sync

```ts
type EntryMetadata = { path: string; size: number; mtime: number; mode: number };
type ManifestEntry = EntryMetadata &
  ({ type: "file"; sha256: string } | { type: "directory" } | { type: "symlink"; link: string });
type SyncPlanRequest = Request<"sync-plan", { manifest: ManifestEntry[] }>;
type SyncPlanResponse = { planId: string; need: string[]; remove: string[] };
type SyncApplyRequest = Request<"sync-apply", { planId: string; bytes: number }>;
type SyncApplyResponse = { applied: number; bytes: number };
```

`manifest` is the full desired source tree, excluding the root and node-managed caches. Paths are unique and every non-root parent must be a directory entry. `size` is an integer byte count for a file and zero for other entries. `mtime` is integer Unix milliseconds and `mode` is the integer permission mask 0..0777 (octal), without special bits. Symlink mode is ignored. A `link` is the relative target interpreted from the link's parent, never absolute. It may contain `..` only if resolution stays inside the tree. Reject cycles and targets outside the workspace or through denied paths.

The node compares content digests and metadata to actual retained state. `need` lists entries requiring creation or update. `remove` lists stale source entries and any old source entry whose type must change. Neither includes node-managed paths. Return both in ascending UTF-8 byte order. The plan is scoped to the lease, workspace generation and full manifest. Only the latest plan can be applied, once. Generating a plan does not modify the workspace.

`sync-apply` takes exactly `bytes` of uncompressed POSIX PAX tar with exactly the entries in `need`, including when there are no entries (empty tar). Recheck lengths, type, file hashes, metadata, confinement and section 6 against the planned entries. Extract without following symlinks, including symlinks created by the same archive. Reject duplicates, unplanned paths, hardlinks, sparse files and special files. Publish the complete desired snapshot or invalidate the old manifest before mutation and keep the workspace unready if apply fails. The client must plan/apply again after a failure before running commands there. `applied` counts successfully applied `need` entries, not removals. The reply's `bytes` is the received archive length. Both are nonnegative integers.

### 4.3 Dependency preparation

```ts
type GitOid = string; // 40 or 64 lowercase hex characters, matching the repository's object format
type PrepareRequest = Request<
  "prepare",
  {
    lockfileDigest: string;
    bun: string;
    gitContext: { head: GitOid; dirty: boolean } | null;
  }
>;
type PrepareResponse = { cacheKey: string; hit: boolean; secs: number };
```

Prepare requires a ready workspace and runs inside lease isolation as the sandbox identity. Ignore workspace `.npmrc` and bunfig files. Use only node-configured package manager settings and the registry policy in section 3.1. Verify `lockfileDigest` against the root `bun.lock`, or `bun.lockb` if the text lockfile is absent. Refuse if both are absent or the digest differs. `gitContext` is descriptive and does not authorize fetching, checking out or running hooks. `bun` must exactly match a verified toolchain. `cacheKey` is opaque and scoped at least by client, repository namespace (use the workspace key without a repo key), backend/toolchain and dependency input digests. Never accept a cache key from the client. A verified warm hit may use a shared lock. Fill misses exclusively and publish only validated results. Quarantine a failed build of that key for 600 s and return `unavailable` during quarantine. A required cold registry fetch without that policy is `unavailable`. Mount node-managed dependency trees read-only during `exec`, `run` and `attach`. `secs` is nonnegative wall time for the verb, including any cache wait.

### 4.4 Execution, attachment and cancellation

```ts
type ExecArgs = {
  execId: string; // fresh per invocation, unique within this lease
  argv: [string, ...string[]];
  cwd: string;
  env: Record<string, string>;
  timeoutS: number; // positive integer, <= granted timeoutS
  outputMaxBytes: number; // positive integer, <= granted outputMaxBytes
};
type ExecRequest = Request<"exec" | "run", ExecArgs & { stdin: string | null }>;
type AttachRequest = Request<
  "attach",
  ExecArgs & {
    io: { mode: "stdio" } | { mode: "pty"; cols: number; rows: number };
  }
>;
type StreamResult = {
  rc: number; // integer 0..255
  secs: number; // nonnegative elapsed wall seconds
  cpuS: number; // nonnegative user + system CPU seconds
  peakRssKiB: number; // nonnegative integer KiB (2^10 bytes), zero if unavailable
  timedOut: boolean; // decoded from the node timeout line, not inferred from rc
};
type SignalRequest = Request<"signal", { execId: string; sig: "SIGINT" | "SIGTERM" | "SIGKILL" }>;
type SignalResponse = { signalled: boolean };
```

`run` is an alias for `exec`. For both `exec` and `attach`, pass argv as an argument vector, with nonempty argv[0], no NUL in any argument and no implicit shell interpolation. Resolve cwd inside the workspace. Re-check the configured environment allowlist and reject disallowed variables or credential values. For `exec`, `stdin` is base64 child input (at most 1048576 decoded bytes), or `null` for no bytes. After the header the client sends no more bytes and keeps SSH stdin open while the executor closes **child** stdin after the inline bytes.

`attach` is reserved for the agent kind, which is not offered in v1 (section 7). The bytes after the request LF go directly to child stdin. In `stdio` mode, stdout is raw (for example ACP) and stderr is separate. `pty` mode uses positive integer initial columns and rows, with terminal output (including merged child stderr) on stdout and protocol lines on SSH stderr. There is no resize or detach operation in v1. For `attach`, SSH stdin EOF closes child stdin without hanging up the PTY or killing the process group. Any backend that cannot preserve this in `pty` mode returns `unavailable` before starting the child. For both `exec` and `attach`, only a disconnect or lease termination kills the process group as a consequence of session closure. Timeouts and explicit `signal` requests still apply. The exec ID is never reused within a lease, and at most one `exec` or `attach` may be live on that lease. `signal` targets only that lease's matching live process group and returns `signalled: false` if none matches, including if it has already exited. It never targets a subsequent invocation.

Stream stdout and stderr separately. Enforce the output limit on combined child bytes before adding protocol metadata. After reaching the cap, stop forwarding child bytes and keep draining until the result, without dropping protocol status. On authoritative completion, the node emits one final stderr line and exits with its `rc`:

```
@@SANDBOX-RC <rc> <secs> <cpuS> <peakRssKiB>@@
```

Use unsigned decimal numerals, no exponent, with up to three fractional digits for the seconds fields. LF terminates the line. A child killed by a signal has `rc = 128 + signal number` (OOM uses 137). If the node kills the process group at the requested `timeoutS`, it emits the section 5 timeout line immediately before the trailer and sets `rc = 124`. In that line `<argv0>` is the executable basename with control characters escaped as JSON string escapes (without surrounding quotes), and `<s>` is the requested integer timeout. A child's own exit 124 has no node timeout line. Release or lease expiry before completion yields `lease_invalid`, and preemption yields `preempted`, never a child trailer.

Only the node may write unescaped protocol lines on SSH stderr. Prefix child stderr lines starting with a backslash, `@@SANDBOX-` or `sandbox-exec: ` with one backslash. If the last child stderr line lacks LF, insert a separator LF before the node marker. Decode these escapes only after parsing protocol lines. Stdout is never parsed as control. Before writing a decoded child line to either stream, the section 5 CLI prefixes exactly one ASCII space to any line that starts at column 0 with `llamactl sandbox: ` or `sandbox-exec: `. It makes no other change and drops no line in this step. Column 0 is the beginning of the stream or the byte after LF, even when the prefix spans chunks or the last line has no LF. Only authoritative node timeout results produce the CLI timeout line. Neither a child lookalike nor the SSH exit status alone proves completion.

### 4.5 Git transfer and workspace file access

```ts
type GitInRequest = Request<"git-in", { head: GitOid; bytes: number }>;
type GitInResponse = { head: GitOid };
type SyncOutRequest = Request<"sync-out", { since: GitOid }>;
type WriteBackRefusal = {
  path?: string;
  reason: "denied-path" | "unsafe-entry" | "secret-content";
};
type SyncOutResponse =
  | { format: "git-bundle"; base: GitOid; head: GitOid; bytes: number }
  | { format: "git-patch"; base: GitOid; bytes: number }
  | { format: "none"; base: GitOid; bytes: 0 }
  | {
      format: "refused";
      base: GitOid;
      bytes: 0;
      refused: [WriteBackRefusal, ...WriteBackRefusal[]];
    };

type FsRequest = Request<
  "fs",
  | { op: "read" | "stat" | "list"; path: string }
  | { op: "write"; path: string; data: string; mode?: number }
  | { op: "glob"; path: string; pattern: string }
>;
type FsResponse =
  | { op: "read"; data: string }
  | { op: "write"; bytes: number }
  | { op: "stat"; entry: ManifestEntry }
  | { op: "list" | "glob"; paths: string[] };
```

`git-in` serves terminal, agent and scratch kinds. Send exactly `bytes` of a Git bundle with one advertised ref at `head`, a commit. The client can construct a WIP commit using a temporary index. The node may accept a thin bundle only if all prerequisites are in that client's workspace object store. Verify object integrity and validate new objects and the checkout against section 6 before publishing the ready workspace. Ignore supplied repo configuration, hooks and external filters. Submodules and special entries are not supported. A scratch client wanting write-back from an empty tree must first import an empty commit as the base.

`sync-out` takes an exact base commit `since` previously imported to the lease. Reject an unknown base, or a non-ancestor base for a bundle. With no changes return `none`. For terminal and agent send a single-tip Git bundle relative to `base`, including committed changes only. For scratch send a Git binary-capable unified patch relative to `base` (including untracked eligible files). Write the structured reply line first, followed immediately by exactly `bytes` of bundle or patch; the other variants have no body. If any path fails policy, refuse the entire write-back with `format: "refused"` and no payload. Omit a refusal's `path` if it cannot be safely encoded or would disclose a credential. The client must not apply any bytes until the complete, validated reply is available. It rechecks paths and content and applies only if the local base matches, without running hooks. Check and build never grant `sync-out`.

The node treats the lease's object store and repository metadata as untrusted. It produces the bundle or patch only inside lease isolation as the sandbox identity, with system, global and repository config ignored, hooks and fsmonitor disabled, no external diff, textconv or filters, and object integrity checks on read. Repository config is never read from the workspace. The node validates the exact payload before returning it without running Git against the lease's repository on the host.

`fs` is reserved for the agent kind. Read and write whole regular files as base64, at most 1048576 decoded bytes per call. Write may replace a regular file atomically or create one in an existing directory (default mode 0600 for new files, otherwise preserve mode if omitted). Stat reports the entry itself and uses manifest units and types. List returns immediate children of a directory. Glob is anchored at the directory `path`, with literal components, `*` and `?` within a component and `**` as a whole component matching zero or more components. Both return workspace-relative paths in ascending UTF-8 byte order and never descend through symlink directories. Enforce section 4 path confinement. `.git` and its contents are never writable through `fs`, directly or through a link. Do not allow links, protected metadata, denied paths or secret content to bypass confinement. Missing paths, incompatible entry types and invalid patterns are `reject`.

### 4.6 Garbage collection

```ts
type GcRequest = Request<"gc">;
type GcResponse = { removed: number; bytes: number; inodes: number };
```

With the separate maintenance grant, GC may collect only the caller's expired or otherwise idle, **unleased** workspaces that qualify under node retention policy. It takes no path or age selector. Re-check liveness under the same exclusion as acquire or reuse, before deletion, and never follow symlinks while deleting entries. An active lease protects its workspace even when it has no running command. Reply counts are nonnegative integers (workspaces removed, allocated bytes and filesystem entries reclaimed). No eligible work returns three zeros. Full-node maintenance is not a client operation.

### 4.7 Errors, refusal and result precedence

```ts
type DataPlaneError =
  | { code: "reject" | "lease_invalid" | "quota"; sshExit: 65; message: string }
  | { code: "unavailable" | "tool_missing" | "preempted"; sshExit: 69; message: string };
```

The node writes one authoritative stderr line `@@SANDBOX-ERR <code> <message>@@` (LF terminated) and exits with `sshExit`. The message is nonempty, one line, contains no control characters, marker delimiters or secrets and is never used for machine decisions. There is no successful structured result or RC trailer on error. Output already streamed before a preemption, or a partial transfer, is not a result. An incomplete or contradictory reply, including an absent trailer for `exec` or `attach` without a valid error line and matching status, is `transport`.

| Node error      | Meaning                                                                             | CLI outcome if terminal       |
| --------------- | ----------------------------------------------------------------------------------- | ----------------------------- |
| `reject`        | Malformed input, missing verb grant or policy violation                             | 75 + `DEFER client_error`     |
| `lease_invalid` | Invalid token, wrong node/owner, or lease no longer active                          | 75 + `DEFER client_error`     |
| `quota`         | Requested data or operation exceeds a granted or storage limit                      | 75 + `DEFER client_error`     |
| `unavailable`   | Supported operation cannot be served now, or is not implemented for this node/class | 75 + `DEFER client_error`     |
| `tool_missing`  | Required verified toolchain is absent                                               | 75 + `DEFER ToolchainMissing` |
| `preempted`     | An admitted lease was preempted during the operation                                | 75 + `DEFER preempted`        |

The following mappings are normative for data-plane requests:

| Verb(s)                   | Condition                                                                                           | Error code or other result              |
| ------------------------- | --------------------------------------------------------------------------------------------------- | --------------------------------------- |
| All                       | Invalid token or mismatch in node, client, lease binding or liveness (other than preemption)        | `lease_invalid`                         |
| All                       | Missing signed or live verb grant                                                                   | `reject`                                |
| All                       | Malformed header, arguments, paths or body, including duplicate fields and length discrepancies     | `reject`                                |
| All                       | Conflicting live operation, unimplemented granted verb, or workspace not ready when required        | `unavailable`                           |
| All                       | A transfer, expanded content or other request exceeds a byte or storage cap                         | `quota`                                 |
| All                       | Lease preempted during the operation                                                                | `preempted`                             |
| `probe`                   | Requested verified Bun version is missing                                                           | `tool_missing`                          |
| `probe`                   | Backend cannot serve the lease                                                                      | `unavailable`                           |
| `sync-plan`, `sync-apply` | Invalid manifest or archive entries, denied or unsafe paths, or secret content                      | `reject`                                |
| `sync-apply`              | Unknown, stale, out-of-scope or already applied `planId`, or content/metadata differs from the plan | `reject`                                |
| `prepare`                 | Lockfile is missing or its digest does not match                                                    | `reject`                                |
| `prepare`                 | Requested verified Bun version is missing                                                           | `tool_missing`                          |
| `prepare`                 | Cache key under quarantine, or a required registry fetch is not permitted                           | `unavailable`                           |
| `exec`, `run`, `attach`   | Disallowed environment key or credential value, or reused `execId`                                  | `reject`                                |
| `exec`, `run`, `attach`   | `timeoutS` or `outputMaxBytes` exceeds the grant, or inline `stdin` exceeds 1 MiB                   | `quota`                                 |
| `attach`                  | Requested PTY mode cannot preserve child stdin EOF semantics                                        | `unavailable`                           |
| `git-in`                  | Invalid bundle, unavailable prerequisites, failed integrity check, or disallowed checkout entry     | `reject`                                |
| `sync-out`                | Unknown base, non-ancestor bundle base, or invalid Git object                                       | `reject`                                |
| `sync-out`                | Path or content fails write-back policy                                                             | Structured `format: "refused"`, no body |
| `fs`                      | Read or write exceeds 1 MiB decoded                                                                 | `quota`                                 |
| `fs`                      | Missing path, incompatible type, invalid pattern, or protected, denied or secret entry              | `reject`                                |
| `gc`                      | Caller lacks the separate maintenance grant                                                         | `reject`                                |

Do not pass `@@SANDBOX-ERR` lines, their SSH statuses 65/69, or raw protocol text through as the check result. Control-plane admission refusals use section 3.4. An SSH establishment failure maps to `ssh`, and a version mismatch to `ContractMismatch`. A structured write-back refusal has no execution rc and maps to `client_error` if the check wrapper encounters it before any run. For a valid RC trailer, apply section 5 to the reported rc with the authoritative timeout line only. An already final check result is never retried or replaced by release or cleanup.

- **Pre-exec:** Before any execution request header bytes have been sent, the client tries the next eligible node on an admission refusal, `tool_missing` (as `ToolchainMissing`), version mismatch, SSH establishment failure, transport loss or preemption. This does not require the re-placement flag. Other failures are terminal. Try a candidate at most once. On exhaustion, emit the last attempted node's mapped reason, or `KindNotOffered` when there were no candidates and no observed refusal or mismatch. A candidate skipped for version mismatch counts as an attempt for this rule.
- **Once execution may have begun:** From the first execution request header byte sent until an authoritative result, only `transport` or `preempted` permits re-placement. The client may submit one replacement execution on a different node, only when the existing re-placement flag is enabled. If no replacement execution can be submitted, emit the original `transport` or `preempted` reason, regardless of any placement refusal. If a replacement is submitted, its result or mapped failure is final. No transport failure proves that the first child did not run.

## 5. Client CLI exit and stderr contract

Penumbra spawns the client CLI and decides from its exit code and one marker line whether the check ran remotely (final result) or has no authoritative remote result (penumbra falls back to running it locally under its own heavy-job gate). This contract preserves the existing testhost exit and marker grammar with the new prefixes below. The v1 markers and child-prefix neutralization in section 4.4 specify exact CLI bytes.

```
llamactl sandbox run --worktree <abs> --cwd <rel> --class test|typecheck|lint|build --local defer --shadow never
                     [--timeout <s>] --tag <tag> -- <argv>
rc = the check's own rc (test {0,1}; typecheck/lint {0,1,2})
   | 75  + line "llamactl sandbox: DEFER <reason>"                 (no authoritative remote result)
   | 64  usage
   | 124 + line "sandbox-exec: <argv0> timed out after <s>s"        (ran, timed out, final)
```

Rules:

1. **Marker lines go to stderr**, each on its own line starting at column 0. Insert a separator LF before the CLI marker if preceding stderr output was not LF terminated. Penumbra's reconciler path reads stderr only, while the terminal path reads combined output. A marker on stdout is invisible to the reconciler.
2. **Documented check codes.** `test`: {0, 1}. `typecheck`, `lint`: {0, 1, 2}. These mean "ran, final". A check failure is never retried. The `build` class uses {0, 1, 2} when enabled. It does not change the fixture-pinned check verdicts.
3. **75 means did-not-run to the interpreter**, whatever the text. It is not proof the child never started. The DEFER line carries the reason chosen in section 4.7: a `SandboxRefusal` value or one of `transport`, `preempted`, `client_error`, `ssh`, `disabled`. Without a DEFER line penumbra still treats 75 as not run.
4. **64 means usage**, whatever the text: a penumbra or configuration bug. Penumbra warns and falls back locally.
5. **124 is a timeout only with the marker line.** 124 without `sandbox-exec: <argv0> timed out after` is an undocumented code.
6. **Any other code is undocumented** (for example 133 for a Bun crash, 137 for OOM, 128+n for signal deaths, 2 for the `test` class). Penumbra treats it as `unexpected_exit:<rc>` and falls back locally. Nodes and clients must not rely on any other code meaning "ran".
7. **The client never crashes into a check code.** The client is a Bun program; an uncaught exception would make Bun exit 1, which penumbra would read as a `test`/`lint` failure. The client must catch every internal error at the top level and exit 75 with `llamactl sandbox: DEFER client_error`. (The testhost interpreter's Python traceback heuristics do not apply to the Bun client.)
8. **Marker lines count only with their code.** A DEFER line with rc 1 is check output; a timeout line with rc 0 is check output. The frozen `v1-defer-line-wrong-rc` row is `verify_via: "interpret"`: it tests penumbra's interpreter only and does not pin emitted CLI bytes. It remains valid with the neutralization in section 4.4.
9. **Kill switches** honoured by the client (the `remote-heavy.disabled` file in the client's state directory or `PENUMBRA_REMOTE_HEAVY=0`) produce 75 + `DEFER disabled`.

Failure to verdict summary:

| failure                                         | client behaviour                                                                     | penumbra sees                       |
| ----------------------------------------------- | ------------------------------------------------------------------------------------ | ----------------------------------- |
| No node offers the kind, or every node refuses  | DEFER `<refusal>` per section 4.7                                                    | 75 -> local fallback                |
| Node too old (no `sandbox.*`) or contract drift | Skip node and record `ContractMismatch` per section 4.7                              | 75 on exhaustion (+ alert on drift) |
| SSH, key or host-key failure before exec        | Mark node down 60 s, try next node, record `ssh` per section 4.7                     | 75 on exhaustion                    |
| Transport drop once execution may have begun    | Mark node down. At most one rerun on another node (flag), else DEFER `transport`.    | Final rc or 75                      |
| check fails                                     | final, never retried                                                                 | 1 / 2                               |
| timeout                                         | node kills the group, client prints the timeout line                                 | 124 + line                          |
| Preempted (guard closed or operator)            | Before exec, try next node. Once exec may have begun, re-place once (flag) or DEFER. | Final rc or 75                      |
| OOM                                             | podman 137 / watchdog                                                                | `unexpected_exit:137` -> local      |
| disk or inodes low                              | `DiskLow` / `InodesLow` refusal                                                      | 75                                  |
| inference guard closed                          | `InferenceGuardClosed` refusal                                                       | 75                                  |

Penumbra-side outcomes decided before the exit code is read (client disabled in config, client binary missing, client killed by a signal, penumbra's own deadline, abort) are penumbra's business and are listed in the fixture as `verify_via: "runner"` rows for completeness.

### 5.1 CLI-to-wire mapping

| CLI `--class` | `acquire.kind` | `acquire.class` | `ttlS` | `priority` | `preemptible` | `waitMs` | Default `--timeout` (s) |
| ------------- | -------------- | --------------- | ------ | ---------- | ------------- | -------- | ----------------------- |
| `test`        | `check`        | `check-m`       | 900    | 0          | true          | 5000     | 300                     |
| `typecheck`   | `check`        | `check-m`       | 900    | 0          | true          | 5000     | 600                     |
| `lint`        | `check`        | `check-m`       | 900    | 0          | true          | 5000     | 600                     |
| `build`       | `build`        | `build-m`       | 1800   | 0          | true          | 5000     | 600                     |

Use the mapped class ID without substituting another ID on refusal. Send `--tag` as `acquire.tag`; `--worktree` selects the local source tree and is never sent as a host path. Send `--cwd` and the arguments after `--` as `exec.args.cwd` and `exec.args.argv`. An explicit `--timeout` must be a positive safe integer number of seconds or the CLI exits 64. Set `exec.args.timeoutS` to the lesser of the requested (or default) timeout and `AcquireResponse.limits.timeoutS`. A timeout marker reports the effective value. The node still enforces lease expiry independently.

## 6. Security invariants

These hold in every phase and every flavour; a change that breaks one is not a v1 change.

1. **No credentials are transferred as workspace or command data.** Only the authenticated protocol endpoints receive the credentials they verify. The command environment is allowlisted and re-checked on the node. Sync and workspace transfer apply a path deny-list (`.env* *.pem id_* .npmrc credentials* .netrc`) to every path component on both sides and scan content for token prefixes (`ll_agt_`, `ghp_`, `gho_`, `sk-`). `.git` is reserved metadata, not a workspace entry.
2. **Exec needs two factors.** Require the authorized key with OpenSSH `restrict`, `from=` and the forced command on a dedicated data-plane account, and a live lease token. `restrict` disables port, agent and X11 forwarding, PTY allocation and the user rc.
3. **The client credential is `sandbox.*` only.** Use pinned, server-authenticated HTTPS for the control plane. The client credential cannot call workload or model-host procedures, whose free-form binaries amount to remote code execution. The operator bearer is never given to clients; `sandbox.drain` is operator-only.
4. **The token never appears in logs or argv**: it is sent on stdin, re-validated per verb against the lease store, and dies with the lease.
5. **Sandboxes never see** the operator's HOME, the llamactl kubeconfig, penumbra tokens, gh/git credentials or ssh keys.
6. **Workspace confinement.** Resolve workspace paths component by component from an open root handle without following symlinks, or perform the operation inside lease isolation as the sandbox identity. Checking a path string then opening it separately is non-conforming. Tar extraction and GC never follow symlinks when creating or deleting entries. `sync-apply` re-validates paths and symlinks and enforces the 512 MiB cap. `fs` never writes `.git`. GC never deletes a workspace held by an active lease.
7. **Write-back only through the client.** Treat the lease's Git repository metadata and object store as untrusted. Produce bundles and patches inside lease isolation only, with system, global and repository config ignored, hooks and fsmonitor disabled, no external diff, textconv or filters, and object integrity checked on read. Never read workspace repository config. The client applies only inside the worktree, never in `.git`, with a matching base hash and without running hooks.
8. **Network by kind.** `check`, `build` and `terminal` have no runtime network (Linux: `--network=none`; macOS native: Seatbelt, loopback only and never to the host's service ports). Brokered and open runtime network are out of scope for the `check` kind. Any registry fetch is separately confined as defined in section 3.1.

## 7. Decisions made in v1

- **Credential binding.** Use distinct node audiences, explicit per-verb grants, pinned HTTPS with header-only bearers and an HTTPS event stream. Cap the control bearer at 900 s. Require restricted forced-command SSH and pin its host key from the control reply. Use unpredictable non-reused lease IDs rather than an extra token generation field. Keep `sandbox.renew`, with an explicit `ok` result and a replacement lease token rather than silently extending a token's signed expiry. See [ADR 0004](../adr/0004-bind-sandbox-credentials.md).
- **Class policy.** Treat catalogue sizes as guidance, bound agent at 3600 s and scratch at 1800 s idle and 7200 s total, and keep `eval`, `service` and `scratch` Linux-container only. Keep ADR 0003's `darwin-native` kind restriction with no argv-based exception and isolate native slots from each other. Derive preemptibility from kind and cap priority by client. Deny unapproved `open` scratch leases and restrict approved egress to public destinations only.
- **Reserved kinds.** v1 nodes do not offer `service` or any `brokered` kind (`agent`, `eval`, `macos-ui`). No v1 field or endpoint grants broker aliases or capabilities, and no verb starts or exposes a service. Do not advertise them, acquire them, or substitute a different network policy for them.
- **Wire naming and status.** Keep `hello` and `exec` and expose `version` and `run` as exact aliases, with `probe` a read-only per-lease check. Check versions before strict decoding and synthesize `ContractMismatch` only on the client. Use one active execution per lease and target it by ID. Treat attach input EOF as a half-close, not a disconnect. Use node-owned status frames and neutralize child marker prefixes with one space on both CLI streams. Keep the existing exit and DEFER values and allow at most one flag-gated replacement after execution may have begun, only for transport loss or preemption.
- **CLI defaults.** Map test, typecheck and lint to `check-m` and build to `build-m`. Request the lowest priority and clamp the CLI timeout to the grant. Build uses the existing non-test code set when enabled.
- **Workspace transfer.** Bind a single-use sync plan to a snapshot with file digests and scope workspace reuse by client and kind. Use race-safe path confinement, including no-follow tar extraction and GC. Bound transfers and inline data, reject partial or unsafe write-back, and generate exports only inside the lease without trusting workspace Git metadata. `sync-out` defines Git and scratch write-back only. Dataset-result and UI-artifact export need a separate contract rather than an implicit transfer format.
- **Dependency preparation.** Prepare inside isolation with node-owned settings. Registry access is opt-in for a separate fetch step, never runtime access. Execution mounts node-managed dependencies read-only.
- **Maintenance.** Require a separate grant for GC and limit it to the caller's eligible unleased workspaces. A lease token does not give the caller general node maintenance authority.
