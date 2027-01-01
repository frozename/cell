# Sandbox contract v1 (`sandbox-contract v1`)

Status: draft v1, pending passing conformance suites.

## 1. Purpose

cell nodes offer short-lived, isolated execution sandboxes ("leases"). llamactl embeds cell and adds fleet admission. penumbra, the first client, runs heavy checks on a node and retains the worktree of record. This contract covers lease control, data-plane execution and the exit and stderr interface of the client CLI that penumbra spawns.

This document and the frozen [exit-table fixture](../../packages/contract/fixtures/sandbox-v1/exit-table.json) specify the draft. The fixture records CLI and interpreter cases with their exit codes, marker lines and penumbra verdicts. [`@cell/contract`](../../packages/contract) contains the wire types and schemas, along with the version and flavour constants and their guards. The implementation conformance suite has not landed.

Fleet placement is not part of sandbox v1. The fleet layer owns offer order. The [llamactl client placement profile](../embedders/llamactl-placement-v1.md) is a non-normative reference for attempt accounting, retry eligibility, node down-marking and selection of the terminal attempt. A client can change placement without changing the sandbox version, provided it preserves this contract's wire and CLI outcome rules.

## 2. Versioning rule

- The version string is `v1`. It appears as `contract: "v1"` in `sandbox.offer` and in the data-plane `hello` reply.
- v1 is an unpublished draft. Until it is published it may be revised in place without a version bump, fixture changes or a conformance run. A revision that adds a capability ships off by default: its fields are optional and their absence keeps the prior behaviour, and nothing that ships sets its grant. Section 10, result export, is part of the v1 draft on those terms. See [ADR 0013](../adr/0013-fold-result-export-into-the-unpublished-v1-contract.md).
- Once v1 is published, changing a defined field, verb, refusal reason, exit code or marker line requires a new version (`v2`), updated schemas and fixtures, and green conformance suites on both sides. Participants pin an exact version. See the [versioning policy](README.md).
- A client and node that disagree on the contract do not run work together. The client maps the mismatch to `ContractMismatch` under section 4.7.
- For `sandbox.offer` and `hello` (or its `version` alias), first decode enough of the reply to read `contract` and, for `hello`/`version`, `protocol`, without applying the expected version's schema or rejecting other fields. Compare the version values before strict parsing. A well-formed but unsupported version is `ContractMismatch`. A missing, malformed or duplicate version field, or a reply that fails strict parsing after the versions match, is a protocol failure (`transport`).
- After publication, additive changes that an old peer can ignore are still a bump. The contract has no minor level.

## 3. Control plane

Each node uses [tRPC v11 HTTP RPC](https://trpc.io/docs/rpc) over server-authenticated HTTPS. Use the default identity transformer and plain UTF-8 JSON, not SuperJSON or a custom transformer. Send a single procedure per request, with no batching, JSONL or method overrides. Use GET with the percent-encoded JSON request object in the `input` query parameter for queries and subscription establishment, and POST with the JSON request object as the `application/json` body for mutations. Send `{}` for an empty request. Non-streaming success replies use `{"result":{"data":...}}` and failures use the standard tRPC JSON error envelope. Classify failures by `error.data.code`, not the error message or HTTP status alone, as specified in section 4.7.

Before sending a credential, the caller verifies the certificate chain and server name and matches the leaf public key to a trusted TLS pin provisioned for that node. No plaintext or unpinned fallback. Carry the credential in `Authorization: Bearer <token>` on every request, including subscription establishment and reconnects, never in a URL. Every procedure except `sandbox.drain` requires the sandbox client credential. Only the operator bearer can call `sandbox.drain`, and the operator bearer is never used by clients.

`sandbox.events` uses [tRPC v11.19.0 tracked SSE framing](https://github.com/trpc/trpc/blob/v11.19.0/packages/server/src/unstable-core-do-not-import/stream/sse.ts) over HTTPS GET (`text/event-stream`) with the identity transformer. This pins the wire reference, not a required library dependency. The only legal event types are:

| SSE event          | Fields and meaning                                                                                                     |
| ------------------ | ---------------------------------------------------------------------------------------------------------------------- |
| `message` (data)   | The default event, with no `event:` line. `id:` is the event's `id`, and `data:` is plain JSON for one `SandboxEvent`. |
| `connected`        | The first frame of each stream. `data:` is a JSON object of tRPC SSE client options, `{}` when unset.                  |
| `ping`             | Optional keepalive with an empty `data:` field.                                                                        |
| `return`           | Normal end of the subscription with an empty `data:` field.                                                            |
| `serialized-error` | Failed end of the stream. `data:` is the plain JSON tRPC error shape, without an outer `error` member.                 |

The tracked client envelope is `{ id, data: SandboxEvent }`, assembled from the SSE fields. It is not another wrapper inside `data:`. Require an explicit `id:` on every data frame and require it to equal `data.id` after decoding. The other frames carry no `id:` and never advance the cursor. `connected` is stream metadata, not proof of authorization. `restore-id` is not a wire event in this profile. A malformed frame or another event type is `transport`. On `serialized-error`, classify `data.code` in the decoded error shape (the string member, not the top-level numeric `code`) under section 4.7, just as for the corresponding HTTP error envelope. A normal `return` is not an error or a sandbox event.

The sole cursor input is `lastEventId`. An explicit resume sends it in the JSON input. For an SSE reconnect, the `Last-Event-ID` header supplies `lastEventId` and takes precedence over the initial JSON input. Resume from the last accepted event ID as specified in section 3.3.

Unless specified otherwise, fields are required, `?` means absent or present with the stated type (not `null`), and enums are closed. Numbers must be finite and integer fields must be JSON safe integers. General identifiers are case-sensitive, nonempty, at most 128 bytes of printable ASCII (0x20–0x7E) and must not contain `@@`. These bounds apply to the control credential's `iss` field, node, client, lease, class, workspace, repository, plan, cache, execution, event and workload identifiers, and host architecture. Where a field has a more specific grammar, that grammar also applies. Paths, digests, SSH host and user fields, and credential encodings have their own rules. The request and lease `tag` and acquire refusal `detail` may be empty but are at most 256 bytes of the same printable ASCII without `@@`. Neither refusal `detail` nor data-plane ERR `message` may start with `llamactl sandbox: `, `sandbox-exec: `, `testhost-run: ` or `testhost-exec: `. `EpochS` is an integer Unix timestamp in UTC seconds. An expiry is exclusive. Check the length of a string before any other rule for it, and apply none of them to one that is too long. Durations use seconds unless a field ends in `Ms`.

A control request's JSON input is at most 65536 bytes in UTF-8. Refuse a longer one as tRPC `BAD_REQUEST` before parsing it.

Nodes must not use client-supplied identifiers (`repoKey`, `tag`, `client` or other request identifiers) as filesystem path components, shell text or option strings unless encoded or hashed first into a form safe for that context, for example a SHA-256 hex digest.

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
  diskGiB?: number; // optional; GiB budget set separately on the tmpfs mounts and the workspace quota, bounded as described below
  inodes?: number; // optional; positive integer; per-lease workspace inode budget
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
  export?: boolean; // section 10; default false, kind check only, set by no shipped class
};
```

| Flavour           | Sandbox OS | Host OS  |
| ----------------- | ---------- | -------- |
| `linux-container` | `linux`    | `linux`  |
| `darwin-native`   | `darwin`   | `darwin` |
| `linux-guest`     | `linux`    | `darwin` |
| `darwin-vm`       | `darwin`   | `darwin` |

The host OS is the OS of the machine running the backend, as listed in the [flavours and backends](../architecture.md) table; [ADR 0003](../adr/0003-darwin-native-runs-check-and-build-only.md) decides which kinds each macOS flavour serves. `SandboxOffer.os` is the host OS and must equal the host OS of every flavour the offer lists. `AcquireRequest.requirements.os` is the sandbox OS, which can differ from the host OS, as with `linux-guest`.

A class is for one kind. Nodes can omit catalogue entries, advertise additional size classes within the same kind policy and offer a subset of the listed flavours. They must not widen the kind's allowed flavours or network policy. If the backend cannot enforce the selected policy, it must refuse instead of substituting weaker isolation. The granted `limits` are no larger than the class limits.

The optional `diskGiB` and `inodes` budgets bound a lease's workspace, applied to each axis separately rather than as one shared pool: `diskGiB` sets the combined size of the sandbox tmpfs mounts and the workspace write quota, and `inodes` sets the tmpfs inode caps and the workspace entry quota. The axes are independent, so a lease can write up to roughly twice its `diskGiB` in total. Tmpfs pages count against the lease's memory, so tmpfs sizes above `memGiB` are effectively capped by memory instead. `diskGiB` is bounded to the range where the GiB-to-byte conversion produces an exactly representable positive byte count: a floor of half a byte (2^-31 GiB, which rounds up to one byte) and a ceiling of 8388607 whole GiB. Only classes offered exclusively by Linux flavours may carry either budget: the Darwin backends do not enforce per-lease budgets, so a class servable there would grant budgets no backend can keep.

| Kind       | Allowed flavours                   | Runtime network | Prepare network      | Size guidance (GiB / cpuPct) | Lease bound                          |
| ---------- | ---------------------------------- | --------------- | -------------------- | ---------------------------- | ------------------------------------ |
| `check`    | `linux-container`, `darwin-native` | `none`          | `none` or `registry` | `check-m` 6 / 200            | At most 900 s                        |
| `build`    | `linux-container`, `darwin-native` | `none`          | `none` or `registry` | `build-m` 8 / 400            | At most 1800 s                       |
| `terminal` | `linux-container`, `linux-guest`   | `none`          | `none`               | `term-s` 4 / 100             | At most class `timeoutS + 60` s      |
| `agent`    | `linux-container`, `linux-guest`   | `brokered`      | `none`               | `agent-m` 6–8 / 200          | At most 3600 s                       |
| `eval`     | `linux-container`                  | `brokered`      | `none`               | `l` 12 / 400                 | At most 7200 s                       |
| `service`  | `linux-container`                  | `lease-private` | `none`               | `svc-s` 2 / 100              | At most 14400 s                      |
| `scratch`  | `linux-container`                  | `none`          | `none`               | `s` 3 / 100                  | At most 1800 s idle and 7200 s total |
| `macos-ui` | `darwin-vm`                        | `brokered`      | `none`               | 8 or more / 400              | At most 7200 s                       |

The table records policy bounds, not availability. The service and brokered rows are reserved and must not be offered in v1 (section 7). A class may set `network.prepare` to `registry` only for `check` or `build`; all other kinds require `none`. This kind restriction does not settle registry support for flavours other than `linux-container` (section 8). A node must reject a class with a prepare policy outside this table. A class may set `export` to `true` only for `check`, and a node must reject a class that sets it for another kind; a class that omits it does not grant export, and section 10.1 governs the grant. Every advertised class publishes exact numeric limits, not ranges. The node sets `pids`, `timeoutS` and `outputMaxBytes` explicitly. A scratch class requires `idleTtlS`. Idle time starts at grant or the last completion of a successful workspace or execution verb, whichever is later. An in-progress workspace or execution verb is not idle. Handshake, probe, signal, GC and renewal do not reset idle time. When an idle scratch lease reaches `idleTtlS`, it transitions to `expired`, emits an `expire` event and the node kills all its lease processes. The absolute expiry applies even while a verb is in progress.

- `none` denies external network. Private loopback is allowed. On `darwin-native`, only the slot's reserved loopback ports are allowed (section 6).
- `brokered` permits only lease-scoped model and tool endpoints. The broker enforces the lease's allowed aliases and capabilities and keeps its credentials outside the sandbox. It does not provide arbitrary IP egress.
- `lease-private` permits traffic only among services in the same lease, or an operator-defined group of leases belonging to the same client. No host or external routes are allowed.
- `open` is reserved in v1. Nodes must not advertise or grant it, including for `scratch`.
- `registry` is a separate opt-in for the cold dependency fetch in `prepare`. It permits access only to node-configured package registries and only from the short-lived fetch unit described in section 4.3. No repository code or lifecycle scripts run in that unit, and the lease itself never gets fetch access.
- For slot reuse, see section 6 item 9. On `darwin-native`, require a dedicated identity for each active slot and a per-slot Seatbelt profile that denies access to other leases' data and processes. Set `HOME` and `TMPDIR` inside the per-lease temporary directory and use Seatbelt to restrict writes to the slot workspace and that temporary directory.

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

The token is an opaque bearer to the client. The issuer signs every claim asymmetrically. The node's control credential verifier is provisioned with public keys only. Signing-key custody is governed by section 6. Unverified `iss` and key ID may only select from configured keys for the issuer and audience. The signature algorithm always comes from configuration, never from an unverified header. Reject MAC-based or unsigned control credentials. Issuer configuration binds each key to the client IDs and nodes it may assert. After signature verification, require `iss` to equal the configured issuer. Control signing keys and per-node exec HMAC keys are separate and are never reused across the two planes.

Decode the claims strictly. Reject unknown or duplicate members, `v` other than `1`, a `verbs` value that is not a nonempty list of unique verbs from `SandboxClientProcedure`, and identifiers that do not match the section 3 grammar. Verify the claims and require `0 < exp - iat <= 900`, `iat <= now + 30` and `now < exp` on establishment and each call. The 30 s clock skew allowance applies only to `iat` in externally issued control claims, not to expiry, and never extends the signed lifetime. The handler must end the subscription with `return` no later than credential expiry. To resume, the client must reconnect with a fresh credential and its `lastEventId`. Verification rules are normative, but the control credential's encoding, signature algorithm, key distribution and issuance are deployment configuration.

Missing credentials or bad signature, claims, time, audience, issuer or node yield tRPC `UNAUTHORIZED` with the fixed message `Unauthorized`. A valid credential missing the procedure's grant yields `FORBIDDEN`. A credential allows only the listed control procedures on that node. It is not itself bound to a lease and grants no SSH/data-plane access. `acquire.client` and an explicit `list.client` must equal the authenticated client or the node returns `FORBIDDEN`. Lease operations and event visibility are limited to that client's leases and refusals. Looking up another client's lease is indistinguishable from looking up a nonexistent lease.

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
    memGiB: number; // total memory budget reserved for sandbox leases
    usedGiB: number; // sum of memory reservations of active leases
    cpuQuotaPct: number; // units as in Resources; zero means no CPU quota offered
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
    probes: { workload: string; value: number; ok: boolean }[]; // workload is opaque; value: measured / reference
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
    repoKey?: string; // opaque repository identity, not a path
  };
  waitMs: number; // integer 0..30000
  outputs?: ExportOutputs; // section 10.1; only for a class with the export grant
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
  createdAt: EpochS; // original grant time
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
    request: { leaseId: string; ttlS: number }; // ttlS is a positive integer
    response:
      | { ok: true; expiresAt: EpochS; execToken: string }
      | { ok: false; reason: "Expired" | "Unknown" };
  };
  "sandbox.release": {
    request: { leaseId: string; outcome?: LeaseOutcome };
    response: { released: true };
  };
  "sandbox.list": { request: { client?: string }; response: Lease[] };
  "sandbox.events": { request: { lastEventId?: string }; event: SandboxEvent };
  "sandbox.drain": { request: { draining: boolean }; response: { draining: boolean } };
};
```

- `offer` and `list` are queries. `events` is a subscription. All other procedures are mutations. Malformed arguments return tRPC `BAD_REQUEST`. Refusal details are sanitized display text, and `retryAfterMs` is a nonnegative integer. The node uses an opaque identifier for each `guard.probes[].workload`, not a workload name, command or path.
- All `SandboxOffer` numeric fields are nonnegative, with positive class limits, TTLs and `cpuCount` as specified. `cpuCount`, pool `cpuQuotaPct`, slot counts and the integer fields of `SandboxClass` and `Resources` are integers. GiB, load averages, guard probe values and host percentages may be fractional. `pool.slots.used` counts active leases, one per lease. It cannot exceed `pool.slots.total`. `flavours` and `kinds` contain no duplicates. `kinds` equals the set of `classes[].kind`.
- The Bun version grammar is exact SemVer 2.0.0 `major.minor.patch` with optional prerelease and build metadata, without a leading `v`, whitespace, ranges or wildcards. A version is at most 256 characters. Compare the whole version string for equality. The same grammar and limit apply to the version in acquire, probe and prepare requests.
- `waitMs` bounds acquire queue time. Omitted flavour means the node selects one allowed by the offered class, with no silent substitution for an explicit request. The success reply identifies the granted kind, class ID and flavour. The SSH port is an integer in 1..65535. Match the SSH server's host key before authenticating over SSH to the fingerprint in the reply received over the server-authenticated control channel. `hostKeyFingerprint` is the OpenSSH form `SHA256:<base64>` (standard base64 without padding, encoding the SHA-256 digest of the SSH public key blob).
- `ssh.host` is at most 253 ASCII bytes, including brackets. It is either a DNS name of dot-separated labels of 1–63 ASCII letters, digits or hyphens, each starting and ending with a letter or digit, or a bracketed IPv6 literal without a zone ID. `ssh.user` matches `[A-Za-z0-9_][A-Za-z0-9_-]{0,127}`. Neither field can begin with `-` or contain whitespace or control characters. Validate the reply before use and construct the SSH argument vector directly, with separate arguments for the user, port, destination and fixed verb. For a bracketed IPv6 literal, strip the brackets for the SSH destination argument. Use the same host and port for host-key pinning and for the SSH connection. Terminate option parsing before the destination. Do not interpolate fields into a shell command or an option string.
- The node sets `preemptible` to true for `check`, `build` and `scratch`, false for `terminal`, regardless of the caller's hint. No v1 preemptibility is assigned to reserved kinds. Effective priority is the lower of the request and the node's configured cap for the client, defaulting to 0 if no cap is configured.
- Acquire sets `createdAt` to grant time and `expiresAt` to grant time plus the lesser of `ttlS` and the class cap. `sandbox.renew` on an active lease sets expiry to the later of the existing expiry and `now + ttlS`, capped at `createdAt + maxTtlS`. A successful renewal always mints a replacement exec token under section 3.5 and returns it atomically with the lease expiry, even if that expiry did not move. `Unknown` means the lease is not visible to the caller. `Expired` means a visible lease is no longer active, including release and preemption. Renewal does not change the original grant time, class, grants or workspace.
- `sandbox.release` is idempotent and returns the same response even for absent or unowned leases, without acting on others' leases. Release, expiry and preemption kill all lease processes as defined in section 6. The node retains the workspace for reuse subject to GC. `outcome` is advisory only. Its `rc` is an integer and `secs` is a nonnegative duration.
- `list` returns retained leases owned by the caller, including terminal states, never tokens. Keep a preempted lease record at least until the `expiresAt` recorded when it was preempted. Do not shorten that expiry on preemption.
- `events` follows a separate sequence per client on each node. Give each event a unique opaque cursor in that sequence using only `[A-Za-z0-9_-]`; clients must not sort or derive IDs or observe a shared sequence. Replay strictly after the supplied `lastEventId`, then continue with live events without a gap. Start with new events if no cursor is supplied. A cursor not both retained and visible to that caller returns `BAD_REQUEST`.
- Emit `expire` once when an active lease becomes expired at its absolute deadline or scratch idle limit. End access and kill its processes even if a verb is live. Emit `reap` only after GC successfully removes a retained unleased workspace, using the last lease that held it, not when a lease merely ends or its record is pruned. Emit `oom` for a node-confirmed out-of-memory kill of the lease's executing child, not based on rc 137 alone. OOM does not itself change lease state or override release, expiry or preemption.
- Drain stops new grants (`Draining`) without releasing active leases.
- `outputs` is the section 10 export declaration. An acquire that omits it behaves as the rest of this section describes. An acquire that declares it for a class without the export grant is `BAD_REQUEST` (section 10.1), and the node records an accepted declaration in its operator log (section 10.6).

### 3.4 Refusal reasons

```ts
type SandboxRefusal =
  | "SandboxDisabled"
  | "KindNotOffered"
  | "ClassUnknown"
  | "FlavourUnavailable"
  | "ToolchainMissing"
  | "PoolMemoryExhausted"
  | "CpuQuotaExhausted"
  | "ConcurrencyCap"
  | "HostMemoryHeadroomLow"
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

The set is closed in v1. `ContractMismatch` is synthesized by the client only. A v1 node never returns it in `AcquireResponse` or emits it in a refusal event. The client uses the failure mappings in section 4.7.

After request validation and authentication, evaluate these eligibility checks in order. Refuse immediately on the first failure, without entering the queue. Also refuse an already queued request immediately if the node becomes disabled or starts draining, in that order.

| Acquire condition                                                                                      | `SandboxRefusal` or grant action |
| ------------------------------------------------------------------------------------------------------ | -------------------------------- |
| Node is disabled                                                                                       | `SandboxDisabled`                |
| Node is draining                                                                                       | `Draining`                       |
| Kind not offered, kind or class runtime policy reserved, or class lists a flavour its kind may not use | `KindNotOffered`                 |
| Kind is offered, but class is unknown or belongs to a different kind                                   | `ClassUnknown`                   |
| Explicit flavour not available for the class, or no class flavour is available                         | `FlavourUnavailable`             |
| No eligible flavour runs the requested sandbox `requirements.os`                                       | `FlavourUnavailable`             |
| No remaining flavour has the exact requested `requirements.bun`                                        | `ToolchainMissing`               |

The reserved runtime network policies in v1 are `brokered`, `lease-private` and `open`. Return `KindNotOffered` if the kind is reserved or the requested class of that kind uses a reserved policy, even if the node is misconfigured to enable it. Do not advertise a class using a reserved policy or substitute another policy to grant the request. Acquire selects the policy through kind and class; there is no request field for overriding it.

A class lists only flavours its kind may use (section 3.1). The node may first narrow a configured class to the flavours it can provision. If the requested class still lists a flavour its kind may not use, such as a `terminal` class listing `darwin-native`, return `KindNotOffered` and do not advertise the class, even if the class also lists an allowed flavour. A class that lists only allowed flavours follows the flavour rows above: a request naming a flavour outside the class gets `FlavourUnavailable`.

For an eligible request, `@cell/node` owns the acquire queue, priority-pending state and re-evaluation loop through the `waitMs` deadline. The node queries the embedder's gate-input provider on every admission evaluation, including re-evaluations of queued requests. The provider returns measurements (load1, host memory available, swap percentage and guard band), not an admission verdict. The node owns the thresholds, including the configured host memory reserve, and performs the checks below in order. While `waitMs` remains, queue the request if any check fails, except as bounded by the queue limits below. At the deadline, report the first check in this order that still fails. `waitMs: 0` means one immediate pass. If all checks pass, grant and clamp `ttlS` to `maxTtlS`.

1. `PoolMemoryExhausted` when `pool.usedGiB` plus the proposed grant's `memGiB` exceeds `pool.memGiB`.
2. `CpuQuotaExhausted` when the sum of active leases' granted `cpuPct` plus the proposed grant's `cpuPct` exceeds `pool.cpuQuotaPct`. Zero means no CPU quota is offered and no positive CPU grant fits. It does not mean unlimited CPU.
3. `ConcurrencyCap` when `pool.slots.used` plus one would exceed `pool.slots.total`, or a higher-effective-priority acquire is pending. While it is pending, no lower-effective-priority acquire can be granted. A pending acquire whose client is at its active-lease limit, or whose active-lease count cannot be read, cannot be granted and does not count. The node evaluates this on every attempt. A request's first evaluation reads each pending client's active-lease count afresh. Re-evaluations of queued requests may share one reading per client for at most 100 ms, and a grant, a release, a suspension or a catalogue change discards it, so a stale reading can delay a grant by at most that interval and never admits a lower-priority acquire past a client that is already eligible.
4. `HostMemoryHeadroomLow` when host memory available for a new grant, less the proposed grant's `memGiB`, would fall below the configured host memory reserve. The reserve protects the host and its other workloads independently of the sandbox pool budget. Determine available memory from the node's host-memory accounting, including commitments not yet reflected in measured use.
5. Host gates: `LoadHigh`, `SwapHigh`, `DiskLow`, `InodesLow`, `OnBattery`, `ThermalHigh`, in that order.
6. Inference guard: `InferenceGuardClosed` when closed, or when throttled and effective priority is below 2.
7. Client quota: `ClientQuotaExceeded`.

The node bounds its acquire queue. The node-wide bound defaults to 1024 queued acquires and the per-client bound to 64; both are configurable. A request that would have to wait is refused at once with `ConcurrencyCap`, whatever check failed first, when the node's queue bound is full: the per-client bound is checked first, then the node-wide bound. Requests that are granted or refused without waiting are not counted against either bound. The node may carry the detail strings `ClientAcquireQueueFull` or `AcquireQueueFull` in `detail`; clients must not depend on them.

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
  iat: EpochS;
  exp: EpochS; // min(lease expiresAt, iat + 900)
};
```

The node sets `iat` to issuance time and `exp` to `min(expiresAt, iat + 900)`, where `expiresAt` is the lease expiry returned alongside the token. Require `0 < exp - iat <= 900`. Clients check this cap against `expiresAt` when decoding a token from an authenticated acquire or renew reply. The node mints and verifies exec tokens with a dedicated per-node HMAC-SHA256 key of at least 256 bits, separate from control keys, using the full 32-byte tag to authenticate every claim. The token is two canonical unpadded base64url segments separated by `.`: first the UTF-8 JSON claims object, then the raw MAC over the ASCII first segment. Reject a token longer than 4096 characters before any MAC work. Token minters must serialize claims without gratuitous escaping, as `JSON.stringify` does for the parsed claims, because escaping every character as `\uXXXX` can otherwise exceed the bound. Reject a missing, invalid or wrong-length MAC segment before decoding claims JSON. The node verifies the MAC in constant time before parsing claims. Reject unknown or duplicate claim keys (including duplicate JSON names with different escapes) and any `v` other than the integer 1. Key management is outside the contract. The token is not an operator or control-plane credential.

Lease IDs are unpredictable, with at least 128 bits from a cryptographically secure random generator. A node must never reuse a lease ID under the same exec key, including after restart or GC. If the node cannot preserve non-reuse across a restart, it must rotate the exec key and stop accepting the old one before issuing leases.

The client must present both the authorized forced-command SSH key for its identity and the token. For **every** data-plane verb (including discovery), match the audience and node, and compare the authenticated SSH client ID from section 4 with both `claims.client` and the lease owner. Match the lease identity, kind, class and workspace to the node's lease record. A mismatch is `lease_invalid`. The requested wire verb must be in both the signed grant and the live grant. On the node's own clock, require `iat <= now` with no issuance skew allowance. A token is multi-use only while `now < min(exp, lease.expiresAt)` and the lease remains active, with no grace after either expiry. Section 4.7 distinguishes preemption from other failures of lease liveness. A renewed lease never revives an expired token. The old token remains usable only until its own expiry and only while the lease is active. An operation already admitted is bounded by the current lease lifetime and its own timeout, not by the original token expiry.

Grant only the wire verbs the node implements for that class and client. Grant `hello` and `version` together, and `exec` and `run` together when execution is supported. Select from the kind policy below, never from client-supplied verb lists. `gc` additionally requires an explicit node-side maintenance grant for the client, checked on each call. `export-plan` and `export-read` additionally require kind `check` and a class that sets `export: true`, checked against the node's current class catalogue on each call (section 10.1).

## 4. Data plane (protocol v3)

One SSH exec per verb. The authorized key uses OpenSSH `restrict` (no port, agent or X11 forwarding, no PTY, no user rc), `from=` for approved client addresses and the forced command. The forced command runs as the dedicated data-plane account and reaches the node-service process over a local channel restricted to that account. Each `authorized_keys` forced command fixes exactly one client ID in trusted server configuration. The node service takes the client ID from that trusted configuration, never from the caller, the environment or `SSH_ORIGINAL_COMMAND`. The requested SSH command is exactly the verb name, with no arguments. Send `execToken` only in the first SSH stdin line (section 6).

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
  | "gc"
  | "export-plan" // section 10, off by default
  | "export-read"; // section 10, off by default
type Request<V extends DataPlaneVerb, Args = Record<string, never>> = {
  verb: V;
  execToken: string;
  args: Args;
};
```

The first line is one UTF-8 JSON object terminated by LF. Its verb must match the SSH command. A JSON header or structured reply line is at most 16777216 bytes, excluding LF. The header of `hello`, `version`, `probe`, `sync-apply`, `prepare`, `signal`, `git-in`, `sync-out`, `gc` and `export-plan` is at most 65536 bytes. An `export-read` header uses the general bound, because its selection may list up to 1024 paths. Reject duplicate or unknown fields (except keys of maps), unexpected bodies and invalid encoding before mutation. A structured reply is one UTF-8 JSON line on stdout and SSH exit 0. The only structured replies with byte bodies are identified below. Body lengths count raw bytes, not JSON or base64. For a request with a finite binary body, write exactly the declared bytes after the LF and then close the SSH write half. All other non-streaming requests close the write half immediately after the LF. Verify EOF before performing the operation; any byte after the header of a no-body request or after the declared body of a finite-body request is `reject`. Streaming requests follow section 4.4. Any missing, malformed or incomplete reply is not a successful operation.

All file paths are workspace-relative UTF-8 POSIX paths with no leading slash, backslash, empty, `.` or `..` component, or NUL. Only a cwd or directory base may be exactly `.` to select the workspace root. A component is at most 255 bytes and a path at most 4095 bytes, both counted in UTF-8. A request with a longer one is malformed. A process in the workspace can still create a longer path by nesting names, so a reply that names existing entries (`remove`, `list`, `glob`, a write-back refusal) may carry one, and receivers must not refuse the reply for its length. Nodes resolve every workspace path component by component from an open handle on the workspace root, without following symlinks (for example Linux `openat2` with `RESOLVE_BENEATH | RESOLVE_NO_SYMLINKS | RESOLVE_NO_MAGICLINKS`, or macOS handle-relative operations with `O_NOFOLLOW_ANY`), or perform the operation inside the lease isolation as the sandbox identity. A check on a path string followed by a separate open is non-conforming. Tar extraction and GC never follow symlinks while creating or deleting entries.

Digests are 64 lowercase hex characters (SHA-256). Base64 byte strings use the standard alphabet with padding. The `bytes` fields for `sync-apply`, `git-in`, `sync-out` and `export-read` are nonnegative integers. The `sync-apply`, `git-in`, `sync-out` and `export-read` bodies and expanded file contents are each limited to 536870912 bytes (512 MiB), or less under node quotas. Bind all state to the authenticated lease and use exclusive workspace access for mutation. Refuse a conflicting live operation as `unavailable`. `hello`, `version`, `probe` and `signal` take no exclusive workspace access and never conflict with a live `exec`, `run` or `attach`.

Discovery, execution and cancellation are common to all offered kinds. The table lists the additional verbs eligible for grants. Reserved rows are not available in v1 (section 7). An implementation need not ship all optional verbs at once. A node must not offer a kind before it can provision a workspace and run it within its policy.

| Kind                        | Workspace and dependency verbs       | Additional verbs                                        |
| --------------------------- | ------------------------------------ | ------------------------------------------------------- |
| `check`                     | `sync-plan`, `sync-apply`, `prepare` | `export-plan`, `export-read` (class opt-in, section 10) |
| `build`, `eval`, `macos-ui` | `sync-plan`, `sync-apply`, `prepare` | None                                                    |
| `terminal`                  | `git-in`, `prepare`                  | `sync-out`                                              |
| `agent`                     | `git-in`, `prepare`                  | `sync-out`, `fs`, `attach`                              |
| `scratch`                   | `git-in`, `prepare`                  | `sync-out`                                              |
| `service`                   | None (node-provisioned image)        | None                                                    |

`gc` is governed by the separate maintenance grant regardless of kind. The export verbs are eligible for `check` only, and only a class that sets `export: true` grants them (section 10.1); no shipped class does. A workspace is ready after a successful import or apply, or if the node provided a ready isolated workspace at grant (for example an empty scratch workspace). `workspaceKey` and all workspace reuse are scoped to the same client and kind. Revalidate a workspace before reuse. Except for discovery, sync/import, signal and GC, a verb against an unready workspace returns `unavailable`.

### 4.1 Discovery

```ts
type HelloRequest = Request<"hello" | "version">;
type HelloResponse = {
  protocol: 3;
  contract: "v1";
  flavour: Flavour;
  toolchains: Toolchains;
  root: string; // absolute path as seen inside the sandbox, at most 4095 bytes, not a host path
  verbs: DataPlaneVerb[]; // unique, intersection of implemented and authorized verbs
};
type ProbeRequest = Request<"probe", { bun?: string }>;
type ProbeResponse = { flavour: Flavour; toolchains: Toolchains };
```

`version` is an alias for `hello`. `HelloResponse.verbs` lists `hello` and `version` together and `exec` and `run` together. It must not list only one name from either pair. A client starts with either discovery verb and validates both versions before any other verb, using the detection order in section 2. `probe` is a read-only readiness check of the leased backend and its toolchain. It takes no argv. If a Bun version is supplied, verify it inside the selected flavour and return `tool_missing` if absent. If the backend cannot serve the lease, return `unavailable`. Otherwise the structured response means ready, and lists verified tools only. Acquisition, renewal, release and lease listing are control procedures, not SSH verbs.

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

Protect any path with a `node_modules` or `.git` component, matched ASCII case-insensitively at any depth. The client excludes the root `node_modules` and `.git` trees from the source and refuses tracked entries with either component deeper in the tree as `client_error`, including test fixtures and package-workspace members. The node must `reject` any entry at or below a protected path in a manifest, tar archive or Git bundle tree, rather than silently ignoring it. The only managed dependency views are those in section 4.3. Repository metadata created by `git-in` itself is not an imported tree entry. Before replacing or deleting a source directory, the node removes any managed dependency views under it without modifying their cache content.

`manifest` is the full desired source tree, excluding the root and protected paths. It holds at most 100000 entries, of all types together. A longer one is malformed. Check its length before validating any entry, and end validation at the first invalid entry. Paths are unique and every non-root parent must be a directory entry. `size` is an integer byte count for a file and zero for other entries. `mtime` is a nonnegative safe integer in Unix milliseconds and `mode` is the integer permission mask 0..0777 (octal), without special bits. Symlink mode is ignored. A `link` is the relative target interpreted from the link's parent, never absolute. It is at most 4095 bytes in UTF-8. It may contain `..` only if resolution stays inside the tree. Reject cycles, targets outside the workspace and traversal through protected paths.

For sync, use the desired tree's entry types to apply the section 6 filename deny-list to the basename of the resolved regular-file entry, including through links. Reject a denied file or a link that resolves to one, not a directory or symlink solely because of its own basename. The client checks the snapshot before sending it. The node checks the manifest during planning and rechecks the archive against the plan during apply. Refuse a manifest that exceeds the path or link target limits during planning, before any mutation. Keep the work of resolving links linear in the total length of the paths and targets. Resolving link targets for validation does not permit extraction through symlinks.

The node compares content digests and metadata to actual retained state. `need` lists desired entries requiring creation or update. `remove` lists stale source entries and any old source entry whose type must change. Neither list includes protected paths. `remove` must include stale denied regular files in the retained source tree, even if the desired tree has a permitted directory or symlink at the same path. It must also include retained entries whose path or link target exceeds the limits above, because no manifest can describe them. Their length alone must not make planning fail. Entries below a directory whose path exceeds the limit need not be listed: removing the directory removes everything below it, at any depth. A node may still bound the entries and the listing size of one inspection, and the entries one apply removes. A retained tree past such a bound is `quota`, whatever the length of its paths, and stays so until the lease ends or the tree shrinks. The node determines `need` from the validated manifest and `remove` from actual retained entry types, without following symlinks for deletion. The lists are untyped paths and receivers cannot infer entry types from their names. Return both in ascending UTF-8 byte order. The plan is scoped to the lease, workspace generation and full manifest. Only the latest plan can be applied, once. Generating a plan does not modify the workspace. A node that opts in to a per-client content store may leave out of `need` a file whose content digest and size it already holds for the same authenticated client and kind; it then installs that entry itself with the planned metadata, after the same checks as an uploaded entry. Whether such a file is left out depends only on that client's own earlier uploads, never on another client's.

`sync-apply` takes exactly `bytes` of uncompressed POSIX PAX tar with exactly the entries in `need`, including when there are no entries (empty tar). Recheck lengths, type, file hashes, metadata, confinement and section 6 against the planned entries. Compare the archive mtime to the manifest mtime in milliseconds: multiply the PAX timestamp in seconds by 1000 and truncate toward zero before comparing. Extract without following symlinks, including symlinks created by the same archive. Reject duplicates, unplanned paths, hardlinks, sparse files and special files.

Apply must delete every old entry in `remove`, even when `need` is empty. If a path is in both lists, delete the old entry before installing its replacement. A retained sync workspace with denied regular files in its source tree must not become ready until those files have been removed. Do not leave them for GC. Publish the complete desired snapshot or invalidate the old manifest before mutation and keep the workspace unready if apply fails. The client must plan/apply again after a failure before running commands there. `applied` counts successfully applied `need` entries, not removals. The reply's `bytes` is the received archive length. Both are nonnegative integers.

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
type CacheKey = string; // lowercase SHA-256 digest
type PrepareResponse = { cacheKey: CacheKey; hit: boolean; secs: number };
```

Prepare requires a ready workspace. Ignore workspace `.npmrc` and bunfig files. Use only node-configured package manager settings and the registry policy in section 3.1. Verify `lockfileDigest` as SHA-256 of the raw bytes of the root `bun.lock`, or `bun.lockb` if the text lockfile is absent. Reject if both are absent or the digest differs. A binary-only lockfile is rejected in v1 even if its digest matches. `gitContext` is descriptive and does not authorize fetching, checking out or running hooks. `bun` must exactly match a verified toolchain.

Allow `patchedDependencies` in the root `package.json` and `bun.lock` only when the two maps have the same keys and path values, treating an omitted map as empty. Before cache lookup, return `reject` without quarantine if any member manifest declares `patchedDependencies`. Each key is `<package name>@<exact version without build metadata>` and must name an existing registry package tuple in the lockfile. Each value is a workspace-root-relative UTF-8 POSIX path ending in `.patch`, with no leading slash, empty, `.` or `..` segment, backslash or NUL. No component may be `node_modules` or `.git`, matched ASCII case-insensitively as in section 4.2.

Patch files are dependency inputs. As with the lockfile and manifests, the node must read them confined to the workspace root without following symlinks. Before cache lookup or fetch, enforce node-configured byte caps for each patch file and for their total size. Exceeding either cap is a policy `reject`, not `quota`, and does not trigger quarantine. An invalid map or path, or a missing or non-regular patch file, returns `reject` without quarantine.

Before cache lookup, the node must parse each patch file's unified diff headers (`---`, `+++` and `diff --git`) and interpret each target relative to the patched package's directory in the staged dependency tree. Return `reject` without quarantine if a file has no parseable header or if any target is absolute, contains an empty, `.` or `..` segment, a backslash, a NUL or a `node_modules` or `.git` component (matched ASCII case-insensitively), or would resolve outside that package directory.

For the `linux-container` flavour, the `cacheKey` inputs are the raw lockfile bytes, exact Bun version, local image digest, sandbox OS, sandbox architecture, kind, the node's registry configuration identity and a SHA-256 digest of the patch set. The patch-set inputs are each entry's key, path and SHA-256 of the patch file bytes. The empty set has the fixed digest `af5570f5a1810b7af78caf4bc70a660f0df51e42baf91d4de5b2328de0e83dfc` in hexadecimal. The `cacheKey` is a SHA-256 digest represented as 64 lowercase hexadecimal characters. The node defines the encoding. Cache-key inputs for other flavours remain open (section 8).

The node stores entries under the authenticated client and a workspace namespace derived from the authenticated client and lease kind, never from `repoKey` or `leaseId`. Never accept a key or namespace from the client. The exclusive fill lock and 600 s quarantine are scoped to the tuple (authenticated client, workspace namespace, `cacheKey`), never to `cacheKey` alone.

A verified warm hit may use a shared lock. Fill misses exclusively and publish only validated results. A successful prepare reports `hit: true` if it exposed a published, verified tree for the tuple without running a fetch unit. The tree may already have existed or may have been published by a concurrent filler while this verb waited. Otherwise it reports `hit: false`. `secs` is nonnegative wall time for the verb, including any cache wait.

In v1, the `linux-container` node performs no offline build. A cache miss without registry permission returns `unavailable`. For other flavours, offline prepare may run inside lease isolation as the sandbox identity. A tree built inside lease isolation is never published to the shared cache. A required cold registry fetch without registry permission returns `unavailable`.

For a permitted fetch, kill all lease processes before network access starts and prevent new lease processes from starting until the fetch unit has shut down. Fetch in a separate short-lived isolation unit, with no lease processes or write access to the workspace. Give it only the validated dependency inputs it needs and a separate staging area. Include patch files at their validated relative paths with the lockfile and manifests, using the same patch bytes that were validated and hashed. Run `bun install --frozen-lockfile --ignore-scripts`, ignoring repository `.npmrc` and bunfig files. Bun applies the patches during the frozen install. Allow only registry packages with `sha512` integrity and declared workspace members. Reject other dependency specifications, including git, `file:`, link and tarball dependencies. Do not execute repository code or package lifecycle scripts in that unit. Operators or clients must exclude repositories whose dependencies require install scripts. This is outside the node contract because the node runs with `--ignore-scripts` and has no repository handle to detect that requirement.

Before publishing a prepared dependency tree, verify every fetched artifact against the lockfile's integrity hashes. Publish nothing if any artifact mismatches. Stop the fetch if the lease terminates. Publish the validated staged tree atomically under its `cacheKey`, then expose it read-only at the managed locations defined below. Never enable registry egress in the lease's own isolation unit. Exec units keep the class's runtime network policy (section 6 item 8).

A nonzero fetch unit exit, a fetch timeout, an artifact integrity verification failure, Bun failing to apply a validated patch, or a publish-time tree validation failure is a failed fill. Quarantine the tuple for 600 s and return `unavailable` for the failure and subsequent prepares of that tuple during quarantine. A node-side failure to start the fetch unit returns `unavailable` without quarantine. A fill aborted because its lease terminated is not a failed fill and is not quarantined.

A node may cap the bytes and inodes of the tree one fill publishes and of all trees published in one workspace namespace. A prepared tree that exceeds such a cap returns `quota` and publishes nothing. It is not a failed fill and is not quarantined, because collection can free the namespace.

Other disagreements between the root or member `package.json` and `bun.lock` that cause the frozen install to fail are failed fills and quarantine the tuple for 600 s. For `linux-container`, the manifest files themselves are not `cacheKey` inputs. Update the lockfile to match the manifests and obtain a new `cacheKey`, or wait out the 600 s quarantine before retrying the same tuple.

Expose managed `node_modules` only at the sandbox root from `hello` and directly under package-workspace member directories declared by the root package manifest. Do not treat arbitrary nested directories as members. These trees are not writable by the sandbox identity during `exec`, `run` or `attach` on any flavour, even if a cache is shared across leases. Use read-only mounts or, on `darwin-native`, deny writes to the dependency trees in Seatbelt, including through alternate paths.

For `linux-container`, [ADR 0007](../adr/0007-linux-container-image-and-dependency-prepare.md) defines the isolation of the separate rootless Podman fetch unit. Remove the lease container and prove it is gone before creating the fetch unit. Keep lease processes blocked until exposure. Exposing a different tree recreates the lease container with read-only binds at `/workspace/node_modules` and any prepared member `node_modules` locations. Recreation terminates all lease processes and resets non-workspace writable state (the `/tmp` and `HOME` tmpfs mounts). Exposing the tree already mounted is a no-op. Clients of process-preserving kinds should prepare before starting background processes. Remove dependency views before re-sync as specified in section 4.2. The lease uses `--network=none` when the class runtime network policy is `none`.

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

`run` is an alias for `exec`. For both `exec` and `attach`, pass argv as an argument vector, with nonempty argv[0], no NUL in any argument and no implicit shell interpolation. argv holds at most 65536 arguments and `env` at most 65536 entries. A longer one is malformed and is refused by its length, before any element is validated. Resolve cwd inside the workspace. Environment keys match `[A-Za-z_][A-Za-z0-9_]*` in full and values must not contain NUL. Re-check the configured environment allowlist and reject disallowed variables or credential values as defined in section 6. For `exec`, `stdin` is base64 child input (at most 1048576 decoded bytes), or `null` for no bytes. The client sends SSH stdin EOF immediately after the header. The node treats this as a write-half close, not a disconnect, and closes child stdin after delivering the inline bytes (immediately for no bytes). It rejects any additional stdin byte before starting the child.

`attach` is reserved for the agent kind, which is not offered in v1 (section 7). The bytes after the request LF go directly to child stdin. In `stdio` mode, stdout is raw (for example ACP) and stderr is separate. `pty` mode uses positive integer initial columns and rows, with terminal output (including merged child stderr) on stdout and protocol lines on SSH stderr. There is no resize or detach operation in v1. For `attach`, SSH stdin EOF closes child stdin without hanging up the PTY or killing the process group. Any backend that cannot preserve this in `pty` mode returns `unavailable` before starting the child. An SSH disconnect kills the invocation's process group, or all lease processes for `check` and `build`. Release, expiry and preemption terminate all lease processes for every kind (section 6).

`execId` matches `[A-Za-z0-9_-]{1,128}` in full, both for starting an invocation and for targeting it. It is never reused within a lease, and at most one `exec`, `run` or `attach` may be live on that lease. `signal` takes no exclusive workspace access. It targets only that lease's matching live process group and returns `signalled: false` if none matches, including if it has already exited. It never targets a subsequent invocation.

Stream stdout and stderr separately. Forward at most `outputMaxBytes` combined child bytes, counted before escaping or adding protocol bytes. Once that many bytes have been forwarded, stop forwarding child bytes and keep draining until the result. Report reaching the cap, even when the child emits exactly that many bytes, with exactly one ASCII `@@SANDBOX-OUTPUT-LIMIT@@` followed by LF on SSH stderr after child output and before the optional timeout line and final RC or ERR line. Do not emit it below the cap. This line does not terminate the child, change its rc or constitute a `quota` error. The client consumes it as protocol metadata, not as child output or a CLI verdict marker.

On authoritative completion, the node writes exactly one RC trailer as the final stderr line and exits with its `rc`. The grammar below describes the whole line. Quoted literals are case-sensitive ASCII, `SP` is byte `0x20` and `LF` is byte `0x0A`. There is no CR or extra whitespace.

```text
rc-line    = "@@SANDBOX-RC" SP uint SP seconds SP seconds SP uint [SP phases] "@@" LF
phases     = phase *("," phase)
phase      = phase-name "=" seconds
phase-name = "request" | "admit" | "spawn" | "run" | "collect" | "finish"
uint       = "0" | [1-9][0-9]*
seconds    = uint ("." [0-9]{1,3})?
```

The fields, in order, are `rc` (0 through 255), `secs`, `cpuS` and `peakRssKiB` (a nonnegative safe integer). A child killed by a signal has `rc = 128 + signal number` (OOM uses 137). When the `check` or `build` child completes or times out, kill all remaining lease processes before emitting status lines, even if they left the invocation's process group. Do not wait for descendants to close inherited output streams before cleanup. For other kinds, a timeout kills at least the invocation's process group. Release or lease expiry before completion yields `lease_invalid`, and preemption yields `preempted`, never a child trailer.

The optional `phases` field carries the exec's phase timings ([ADR 0009](../adr/0009-carry-optional-exec-phase-timings-in-the-rc-trailer.md)). A node writes it only when its operator enables it; by default the trailer has the four fields above and no `phases` field. A client accepts both forms. Each phase name appears at most once and in the order the grammar lists them. The field names every phase the exec passed through, with the wall seconds the node measured on a monotonic clock, rounded to the millisecond. A phase the exec never entered is absent, not zero.

| Phase     | Interval                                                                                                                                                                 |
| --------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `request` | From the node receiving the request through header decoding, exec-token verification, argument validation and the stdin EOF check.                                       |
| `admit`   | Lease activity admission (exclusive access, the exec-ID replay check and the lease re-check), the credential, readiness, environment and limit checks, up to the launch. |
| `spawn`   | The backend launch until the child runs: invocation placement, a helper launch and, for a unit created at first use, the container start.                                |
| `run`     | The child running, until it exits, the deadline fires or the exec is cancelled. `spawn` and `run` together cover the interval `secs` measures.                           |
| `collect` | Stopping the remaining processes (the whole unit for `check` and `build`) and draining output, which run concurrently.                                                   |
| `finish`  | Releasing the lease activity and composing the reply, up to this line.                                                                                                   |

The phases are consecutive, so their unrounded sum is the node's measured wall time for the exec, from receiving the request to composing this line. After rounding, the sum of the listed values is within 0.5 ms per listed phase of that wall time. Workspace sync, dependency preparation, acquire and release are separate verbs, not exec phases. Like `cpuS` and `peakRssKiB`, the timings are diagnostic only: a client checks their grammar as part of the trailer and never uses their values for a protocol, retry, placement or security decision. The one exception is an opt-in, client-side choice of `acquire.class` among classes the client may already request ([ADR 0010](../adr/0010-select-sandbox-classes-from-rolling-p95-metrics.md)). ERR lines carry no timings.

When the node enforces `timeoutS`, it computes the section 5 timeout line from the request's `argv` and effective `timeoutS`, writes it immediately before the RC trailer, and sets `rc = 124`. The client treats an unescaped SSH stderr line starting with `sandbox-exec: ` as a timeout candidate. Accept it only if its bytes, including LF, match the client's independent computation exactly and the trailer has `rc = 124`. A wrong, misplaced or duplicate timeout line, or one without a valid RC trailer, is `transport`. Set `timedOut` to true only for a verified timeout. A valid trailer with rc 124 and no node timeout line is the child's own exit and has `timedOut: false`. The CLI never forwards a node timeout line. For a verified timeout it emits its own independently computed line.

Only the node may write unescaped protocol lines on SSH stderr. Prefix child stderr lines starting with a backslash, `@@SANDBOX-` or `sandbox-exec: ` with one backslash. If the last forwarded child stderr line lacks LF, insert a separator LF before the first protocol line. Decode these escapes only after parsing protocol lines. Stdout is never parsed as control. Before writing decoded child output to either stream, the section 5 CLI applies two steps in this order. The node forwards child bytes unchanged. Both steps are client-side.

1. Terminal sanitization, separately for stdout and stderr. Plain text passes through unchanged, including LF, CR and every other C0 control except ESC. Of the escape sequences only SGR is kept: `CSI` followed by digits, `;` and `:` and a final `m` (at most 128 parameter characters), in the 7-bit `ESC [` form even when the child sent the 8-bit introducer U+009B. The CLI strips every other CSI sequence, every OSC string whatever its terminator (so OSC 52 clipboard writes and OSC 8 hyperlinks never reach the terminal), DCS, SOS, PM and APC strings, two-byte and charset escape sequences, and the C1 control characters U+0080 through U+009F. A string sequence ends at BEL, ST (`ESC \` or U+009C), CAN or SUB, and an ESC followed by anything else inside it starts a new sequence. A control character or other out-of-grammar character inside a CSI sequence abandons it and is then read as ordinary input, so a following LF is kept. An unterminated sequence at the end of the stream is dropped, together with any LF it contained. Parse state carries across chunks, and the output does not depend on how the input is split into chunks.
2. Marker neutralization, on the sanitized text. The CLI prefixes exactly one ASCII space to any line that starts at column 0 with `llamactl sandbox: `, `sandbox-exec: `, `testhost-run: ` or `testhost-exec: `. It makes no other change in this step. Column 0 is the beginning of the sanitized stream or the byte after LF, even when the prefix spans chunks or the last line has no LF. No other character starts or ends a line, CR, U+2028 and U+2029 included. Sanitizing runs first because stripping a sequence can expose a marker prefix at the start of a line.

The CLI's own status lines (the timeout line and the DEFER line) are never sanitized or neutralized. Each starts at column 0 of what was actually written: if the sanitized stderr is nonempty and does not end in LF, the CLI inserts one separator LF before the status line. The separator is decided from the sanitized stderr, not the raw child stderr, because sanitizing can remove a final LF together with an unterminated sequence. Only authoritative node timeout results produce the CLI timeout line. Neither a child lookalike nor the SSH exit status alone proves completion.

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

`git-in` serves terminal, agent and scratch kinds. Send exactly `bytes` of a Git bundle with one advertised ref, named exactly `refs/cell/git-in`, at `head`, a commit. The node refuses a bundle that advertises any other ref name, more than one ref, or the same ref twice. The client can construct a WIP commit using a temporary index. The node may accept a thin bundle only if all prerequisites are in that client's workspace object store. Verify object integrity and validate new objects and the checkout against section 6 before publishing the ready workspace. Apply section 4.2's link and resolved-basename deny rules to the checkout. Ignore supplied repo configuration, hooks and external filters. Submodules and special entries are not supported. A scratch client wanting write-back from an empty tree must first import an empty commit as the base.

`sync-out` takes an exact base commit `since` previously imported to the lease. Reject an unknown base, or a non-ancestor base for a bundle. With no changes return `none`. For terminal and agent send a single-tip Git bundle relative to `base`, including committed changes only. For scratch send a Git binary-capable unified patch relative to `base` (including untracked eligible files). Write the structured reply line first, followed immediately by exactly `bytes` of bundle or patch; the other variants have no body. If any path fails policy, refuse the entire write-back with `format: "refused"` and no payload. Omit a refusal's `path` if it cannot be safely encoded or would disclose a credential. The client must not apply any bytes until the complete, validated reply is available. It rechecks paths and content and applies only if the local base matches, without running hooks. Check and build never grant `sync-out`.

The node treats the lease's object store and repository metadata as untrusted. It produces the bundle or patch only inside lease isolation as the sandbox identity, with system, global and repository config ignored, hooks and fsmonitor disabled, no external diff, textconv or filters, and object integrity checks on read. Repository config is never read from the workspace. The node validates the exact payload before returning it without running Git against the lease's repository on the host.

`fs` is reserved for the agent kind. Read and write whole regular files as base64, at most 1048576 decoded bytes per call. Write may replace a regular file atomically or create one in an existing directory. The optional `mode` is an integer permission mask 0..0777 (octal). If omitted, use 0600 for new files and preserve mode for existing files. Stat reports the entry itself and uses manifest units and types. List returns immediate children of a directory. Glob is anchored at the directory `path`. Match case-sensitively: `*` matches zero or more characters and `?` matches one character within a component. `**` matches zero or more components and is invalid inside a component. There are no other metacharacters or escape syntax. A pattern is at most 4095 bytes. List and glob return workspace-relative paths in ascending UTF-8 byte order and never descend through symlink directories. Enforce section 4 path confinement. Protected paths from section 4.2 are never writable through `fs`, directly or through a link. Apply the filename policy in section 6 to entries known to be regular files, not to directory components or glob patterns. For `list` and `glob`, omit denied entries from the results rather than rejecting the operation because a candidate entry is denied. Missing paths, incompatible entry types, invalid patterns, directly requested denied regular files and secret content are `reject`.

### 4.6 Garbage collection

```ts
type GcRequest = Request<"gc">;
type GcResponse = { removed: number; bytes: number; inodes: number };
```

With the separate maintenance grant, GC may collect only the caller's expired or otherwise idle, **unleased** workspaces that qualify under node retention policy. It takes no path or age selector. Re-check liveness under the same exclusion as acquire or reuse, before deletion, and never follow symlinks while deleting entries. An active lease protects its workspace even when it has no running command. Reply counts are nonnegative integers (workspaces removed, allocated bytes and filesystem entries reclaimed). No eligible work returns three zeros. Full-node maintenance is not a client operation.

### 4.7 Errors, refusal and result precedence

```ts
type DataPlaneError =
  | { code: "reject" | "quota"; sshExit: 65; message: string }
  | { code: "lease_invalid"; sshExit: 65; message: "Invalid lease" }
  | { code: "unavailable" | "tool_missing" | "preempted"; sshExit: 69; message: string };
```

The node writes exactly one ERR line as the **final stderr line** and exits with the `sshExit` for its code. The grammar uses the ASCII literals, `SP` and `LF` defined in section 4.4 and describes the whole line:

```text
err-line = "@@SANDBOX-ERR" SP code SP message "@@" LF
code     = "reject" | "lease_invalid" | "quota" | "unavailable" | "tool_missing" | "preempted"
message  = 1 through 256 bytes in 0x20..0x7E, without the byte sequence "@@"
```

The message for `lease_invalid` is always exactly `Invalid lease`. Messages must follow section 3's CLI-prefix restriction, must not contain secrets and are never used for machine decisions. There is no successful structured result, timeout line or RC trailer on error. Output already streamed before a preemption, or a partial transfer, is not a result. An incomplete or contradictory reply is `transport`, including trailing stderr bytes after the final line, a duplicate or misplaced output-limit line, or a final line whose `rc` or `sshExit` does not match the SSH exit status. `exec`, `run` and `attach` require either a valid RC trailer or a valid ERR line with the corresponding status.

| Node error      | Meaning                                                                             | CLI outcome if terminal       |
| --------------- | ----------------------------------------------------------------------------------- | ----------------------------- |
| `reject`        | Malformed input, missing verb grant or policy violation                             | 75 + `DEFER client_error`     |
| `lease_invalid` | Invalid token, binding mismatch, or lease absent, released or expired               | 75 + `DEFER client_error`     |
| `quota`         | Requested data or operation exceeds a granted or storage limit                      | 75 + `DEFER client_error`     |
| `unavailable`   | Supported operation cannot be served now, or is not implemented for this node/class | 75 + `DEFER client_error`     |
| `tool_missing`  | Required verified toolchain is absent                                               | 75 + `DEFER ToolchainMissing` |
| `preempted`     | Lease preempted before or during the operation                                      | 75 + `DEFER preempted`        |

For every data-plane verb, stop at the first failing stage in this order:

1. Validate the outer header and match its verb to the SSH command (`reject`). Do not validate the verb arguments or read the body at this stage. Before parsing the line, a node may refuse one that nests deeper, or holds more JSON values, than any valid request for the verb.
2. Verify the token's MAC and claims, including expiry and the node, SSH client and lease bindings (`lease_invalid`). An absent lease record cannot satisfy the binding.
3. Check lease state. A lease in state `preempted` returns `preempted` for any verb, even if it was preempted before the request. A released or expired lease returns `lease_invalid`.
4. Require the signed and live grants, including the separate maintenance grant for `gc` and the class export grant for `export-plan` and `export-read` (`reject`).
5. Require the granted verb to be implemented for this node and class (`unavailable`).
6. Validate the arguments, encodings and body framing (`reject` for malformed input). Enforce the request and expanded-content limits, including inline stdin, requested run limits and decoded `fs` writes (`quota`).
7. Check workspace readiness and conflicting live operations (`unavailable`), subject to the exceptions in section 4.
8. Apply the verb-specific policy and result checks below.

A node may bound the requests it has open and the header bytes it holds, for each client and for each lease. It refuses a request past such a bound as `unavailable`, either before stage 1 or between stages 5 and 6, and then no operation has started: a client may send the same request again once another of its requests has ended. What one client holds must not make the node refuse another client's request in this way.

If the lease is preempted while the operation is live, abort it with `preempted`. If it is released or expires while the operation is live, abort it with `lease_invalid`. Do not complete an operation successfully after its lease has terminated.

| Verb(s)                   | Condition                                                                                                 | Error code or other result                         |
| ------------------------- | --------------------------------------------------------------------------------------------------------- | -------------------------------------------------- |
| `probe`                   | Requested verified Bun version is missing                                                                 | `tool_missing`                                     |
| `probe`                   | Backend cannot serve the lease                                                                            | `unavailable`                                      |
| `sync-plan`, `sync-apply` | Invalid manifest or archive entries, protected or unsafe paths, denied regular files or secret content    | `reject`                                           |
| `sync-apply`              | Unknown, stale, out-of-scope or already applied `planId`, or content/metadata differs from the plan       | `reject`                                           |
| `prepare`                 | Lockfile is missing or its digest does not match                                                          | `reject`                                           |
| `prepare`                 | Requested verified Bun version is missing                                                                 | `tool_missing`                                     |
| `prepare`                 | Disallowed dependency spec, binary-only lockfile or missing, malformed or non-`sha512` lockfile integrity | `reject` (no quarantine)                           |
| `prepare`                 | Member manifest declares `patchedDependencies`                                                            | `reject` (no quarantine)                           |
| `prepare`                 | Invalid patch map or path, missing or non-regular patch file, or patch byte cap exceeded                  | `reject` (no quarantine)                           |
| `prepare`                 | No parseable patch header, invalid patch target or target outside the patched package directory           | `reject` (no quarantine)                           |
| `prepare`                 | Bun fails to apply a validated patch                                                                      | `unavailable` (failed fill, quarantined for 600 s) |
| `prepare`                 | Failed fill (nonzero fetch unit exit, timeout or publish-time tree validation failure)                    | `unavailable` (quarantined for 600 s)              |
| `prepare`                 | Fetched artifact fails integrity verification                                                             | `unavailable` (failed fill, quarantined for 600 s) |
| `prepare`                 | Node fails to start the fetch unit                                                                        | `unavailable` (not quarantined)                    |
| `prepare`                 | Prepared tree exceeds a node-configured dependency cache byte or inode cap, per fill or per namespace     | `quota` (not quarantined, nothing published)       |
| `prepare`                 | Tuple (authenticated client, workspace namespace, `cacheKey`) is under quarantine                         | `unavailable`                                      |
| `prepare`                 | `linux-container` cache miss without registry permission, or a required registry fetch is not permitted   | `unavailable`                                      |
| `exec`, `run`, `attach`   | Disallowed environment key, NUL in an environment value, credential content or reused `execId`            | `reject`                                           |
| `attach`                  | Requested PTY mode cannot preserve child stdin EOF semantics                                              | `unavailable`                                      |
| `git-in`                  | Invalid bundle, unavailable prerequisites, failed integrity check, or disallowed checkout entry           | `reject`                                           |
| `sync-out`                | Unknown base, non-ancestor bundle base, or invalid Git object                                             | `reject`                                           |
| `sync-out`                | Path or content fails write-back policy                                                                   | Structured `format: "refused"`, no body            |
| `fs`                      | Read or write exceeds 1 MiB decoded                                                                       | `quota`                                            |
| `fs`                      | Missing path, wrong type, bad pattern, protected write, direct access to denied file, or secret content   | `reject`                                           |

`export-plan` and `export-read` add the rows of section 10.4 to this table.

Do not pass `@@SANDBOX-ERR` lines, their SSH statuses 65/69, or raw protocol text through as the check result. Control-plane admission refusals use section 3.4. The following mapping applies to both tRPC HTTP error envelopes and SSE `serialized-error` frames. A tRPC `NOT_FOUND` for an unsupported `sandbox.*` procedure maps to `ContractMismatch`, as does a version mismatch. Nodes must not use `NOT_FOUND` for an application-level absence in a supported procedure. tRPC `UNAUTHORIZED`, `FORBIDDEN` and `BAD_REQUEST` map to `client_error`. Every other tRPC error code, including `INTERNAL_SERVER_ERROR`, and connection, TLS, pin and malformed reply failures map to `transport`.

An SSH establishment failure maps to `ssh`. A structured write-back refusal has no execution rc and maps to `client_error` if the check wrapper encounters it before any run. For a valid RC trailer the CLI uses the reported rc and emits a timeout line only after verification under section 4.4. A failed release does not change the CLI outcome and does not prove that the node failed to release the lease. An already final check result is never retried or replaced by release or cleanup. No transport failure proves that the child did not run.

## 5. Client CLI exit and stderr contract

Penumbra spawns the client CLI. Its interpreter takes the CLI exit code (`rc`), CLI stderr and the requested check class (`test`, `typecheck`, `lint` or `build`). It uses the class's code set and any matching marker to decide whether the check ran remotely with a final result or has no authoritative remote result and falls back to running locally under its own heavy-job gate. This contract preserves the existing testhost exit and marker grammar with the new prefixes below. The v1 markers and child-prefix neutralization in section 4.4 specify exact CLI bytes.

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
3. **75 means did-not-run to the interpreter**, whatever the text. It is not proof the child never started. The DEFER line carries the terminal reason mapped under section 4.7: a `SandboxRefusal` value or one of `transport`, `preempted`, `client_error`, `ssh`, `disabled`, `repo_not_allowed`, `toolchain_unsupported`. Without a DEFER line penumbra still treats 75 as not run.
4. **64 means usage**, whatever the text: a penumbra or configuration bug. Penumbra warns and falls back locally. The CLI preserves a child's own exit 64 or 75 without manufacturing a usage or DEFER line. The interpreter still reads those codes as usage or did-not-run, respectively, and triggers local fallback.
5. **124 is a timeout only with the marker line.** 124 without `sandbox-exec: <argv0> timed out after` is an undocumented code.
6. **Any other code is undocumented** (for example 133 for a Bun crash, 137 for OOM, 128+n for signal deaths, 2 for the `test` class). Penumbra treats it as `unexpected_exit:<rc>` and falls back locally. Nodes and clients must not rely on any other code meaning "ran".
7. **The client never crashes into a check code.** The client is a Bun program; an uncaught exception would make Bun exit 1, which penumbra would read as a `test`/`lint` failure. The client must catch every internal error at the top level and exit 75 with `llamactl sandbox: DEFER client_error`. (The testhost interpreter's Python traceback heuristics do not apply to the Bun client.)
8. **Result markers count only with their code.** A DEFER line with rc 1 is check output, as is a timeout line with rc 0. The frozen `v1-defer-line-wrong-rc` row is `verify_via: "interpret"` and tests penumbra's interpreter only. It does not pin emitted CLI bytes and remains valid with the neutralization in section 4.4. The reference parser in `@cell/contract`, `parseMarkers(stderr, rc)`, reports a DEFER result marker only with rc 75 and a timeout result marker only with rc 124, at column 0 of a stderr line.
9. **Kill switches** honoured by the client (the `remote-heavy.disabled` file in the client's state directory or `PENUMBRA_REMOTE_HEAVY=0`) produce 75 + `DEFER disabled`. The SDK does not read `PENUMBRA_REMOTE_HEAVY`; the embedder wires it, see [`docs/embedding.md`](../embedding.md).
10. **Cache-hit evidence is informational.** The CLI writes a line only for the candidate whose `exec` produced the result (section 5.1). If that candidate's prepare succeeded, write `llamactl sandbox: CACHE_HIT 1` for `hit: true` or `llamactl sandbox: CACHE_HIT 0` for `hit: false` to stderr at column 0, once per CLI invocation, after that candidate's prepare and before forwarding its child output. Emit no line if no candidate produced an `exec` result or if that candidate's prepare did not run or did not succeed. The line never changes the meaning of the exit code. The reference parser recognises it with any rc, accepts an optional trailing CR and uses the first valid line if duplicates appear. It returns `cacheHit` separately from the result marker, with `undefined` when there is no valid cache-hit line.

For the timeout line, start with the POSIX basename of `argv[0]`. If it is `bun` or `bunx` and `argv[1]` is nonempty, does not start with `-` and is not in the exact, case-sensitive list below, use the POSIX basename of `argv[1]` instead. Compare the raw `argv[1]` to the list before taking its basename. Do not inspect later arguments, project scripts, installed tools or the running Bun version. For `[bun, test]` the token is `bun`, and for `[bun, tsc, -b]` it is `tsc`.

The fixed v1 Bun built-in subcommand list (including aliases and reserved command words) is:

`a`, `add`, `audit`, `auth`, `build`, `bun`, `c`, `check`, `ci`, `cloud`, `completions`, `config`, `create`, `dedupe`, `deploy`, `discord`, `exec`, `fuzzilli`, `getcompletes`, `help`, `i`, `info`, `init`, `install`, `link`, `list`, `login`, `logout`, `outdated`, `patch`, `patch-commit`, `pm`, `prune`, `publish`, `r`, `remove`, `repl`, `rm`, `run`, `test`, `uninstall`, `unlink`, `up`, `update`, `upgrade`, `use`, `whoami`, `why`, `x`.

Keep at most the first 255 UTF-16 code units of the selected basename, which holds any name a Linux filesystem can store. Encode the result as JSON string contents without the surrounding quotes. Use the short escapes `\b`, `\t`, `\n`, `\f` and `\r` where applicable and lowercase `\u00xx` for the other characters in U+0000 through U+001F and U+007F through U+009F. Write an unpaired surrogate, including one the bound leaves, as lowercase `\udxxx`. Escape `"` and `\`, and leave other characters unchanged. `<s>` is `exec.args.timeoutS` as an unsigned decimal integer without leading zeros. Encode the complete line in UTF-8 and terminate it with exactly one LF on both the SSH and CLI streams.

Failure to verdict summary:

| failure                                          | client behaviour                                                           | penumbra sees                  |
| ------------------------------------------------ | -------------------------------------------------------------------------- | ------------------------------ |
| No node offers the kind, or admission is refused | DEFER `<refusal>` per section 4.7 when terminal                            | 75 -> local fallback           |
| Node too old (no `sandbox.*`) or contract drift  | DEFER `ContractMismatch` when terminal                                     | 75 -> local fallback           |
| SSH, key or host-key failure before exec         | DEFER `ssh` when terminal                                                  | 75 -> local fallback           |
| Transport drop once execution may have begun     | DEFER `transport` when terminal                                            | 75 -> local fallback           |
| check fails                                      | final, never retried                                                       | 1 / 2                          |
| timeout                                          | node kills all check/build lease processes, client prints the timeout line | 124 + line                     |
| Preempted (guard closed or operator)             | DEFER `preempted` when terminal                                            | 75 -> local fallback           |
| OOM                                              | Preserve an authoritative OOM child result of 137.                         | `unexpected_exit:137` -> local |
| disk or inodes low                               | `DiskLow` / `InodesLow` refusal                                            | 75                             |
| inference guard closed                           | `InferenceGuardClosed` refusal                                             | 75                             |

Exit-table rows with `verify_via: "runner"` are outcomes of the client runner, outside the interpreter. The runner decides them independently of interpreting an ordinary CLI exit. They include the client being disabled in config, a missing client binary, the CLI being killed by a signal, penumbra's own deadline, and abort. Such rows do not prescribe an interpreter verdict for an `rc`, stderr and check class.

### 5.1 CLI-to-wire mapping

| CLI `--class` | `acquire.kind` | `acquire.class` | `ttlS` | `priority` | `preemptible` | `waitMs` | Default `--timeout` (s) |
| ------------- | -------------- | --------------- | ------ | ---------- | ------------- | -------- | ----------------------- |
| `test`        | `check`        | `check-m`       | 900    | 3          | true          | 5000     | 300                     |
| `typecheck`   | `check`        | `check-m`       | 900    | 3          | true          | 5000     | 600                     |
| `lint`        | `check`        | `check-m`       | 900    | 3          | true          | 5000     | 600                     |
| `build`       | `build`        | `build-m`       | 1800   | 2          | true          | 5000     | 600                     |

Use the mapped class ID without substituting another ID on refusal. For this CLI interface the only valid values for `--local` and `--shadow` are `defer` and `never`, respectively. Invalid values exit 64 before any remote operation. An explicit `--timeout` must be a positive safe integer number of seconds or the CLI exits 64. Send `--tag` as `acquire.tag`; `--worktree` selects the local source tree and is never sent as a host path.

Build the source snapshot from the current worktree, not from indexed file contents. Enumerate tracked paths with `git ls-files --cached -z` and deduplicate them. Apply section 4.2 to the tracked path names before dropping deleted files. The only untracked paths eligible for inclusion are the intersection of `git ls-files --others --exclude-standard -z` and an explicit per-repository client allowlist of exact worktree-relative regular-file paths (empty by default, no globs or recursive directory entries). An explicit untracked allowlist path at or below a protected path is `client_error`, even if Git did not enumerate it. Neither input can bypass sections 4.2 or 6. Exclude the root `node_modules` and `.git` trees, refuse a tracked deeper protected path as `client_error`, and reject unsupported entry types. Add directory entries for the required parents and do not traverse symlinks. The manifest and apply archive describe the same snapshot.

Read the exact Bun version from the root `package.json` `packageManager` field if it is a Bun pin (`bun@<version>`). Otherwise use the trimmed contents of the root `.bun-version` file if present. Validate the selected version against section 3.3. An invalid Bun pin or invalid `.bun-version` used as the source is `client_error`. Send the chosen version in `acquire.requirements.bun` and use it for `prepare.bun`. If neither source supplies a version, omit the requirement when there is no lockfile to prepare, or report `client_error` before acquiring when there is one.

For each candidate that reaches acquire, use this sequence, without skipping a failed step:

1. **Acquire.** Send the mapped request, with `client` from the control credential's authenticated identity. Keep the lease expiry, exec token and grants from the reply.
2. **Hello.** Connect using the granted SSH target and pinned host key, send `hello` with the exec token, and validate versions and the reply before any other data-plane verb.
3. **Sync.** Send `sync-plan` with the manifest, then `sync-apply` with the returned plan ID and a PAX archive of exactly the requested entries, including an empty archive when `need` is empty.
4. **Prepare only with a lockfile.** If the synced snapshot contains a root `bun.lock`, or otherwise a root `bun.lockb`, send `prepare` with the lockfile digest, selected Bun version and `gitContext: null`. Without either lockfile, do not call `prepare`.
5. **Exec.** Send `--cwd` and arguments after `--` as `exec.args.cwd` and `exec.args.argv`. Send only values of set keys in the client's configured environment allowlist (empty by default), not the ambient environment wholesale. The node separately enforces its allowlist. Use `stdin: null`, use `AcquireResponse.limits.outputMaxBytes` unchanged, and generate a fresh 128-bit random `execId` encoded as 32 lowercase hex digits for each invocation. Do not reuse it within a lease. Set `timeoutS` to the lesser of the requested (or default) timeout and the grant's `limits.timeoutS`. A timeout marker reports the effective value. The node still enforces lease expiry independently.
6. **Release.** After each successful acquire, attempt `sandbox.release` even if a later step fails. Do so before moving to the next candidate or returning. A failed release does not change the result (section 4.7).

Keep each candidate's prepare response associated with its own `exec`. Use only the response for the candidate whose `exec` produced the result to emit the cache-hit line in section 5 rule 10.

From acquire until the end of data-plane work, call `sandbox.renew` with the mapped `ttlS` when less than `ttlS / 3` remains before the earlier of the lease's `expiresAt` and the current token's signed `exp`. Read `exp` from the token claims in the authenticated acquire or renew reply and require it to equal the cap in section 3.5. Replace both the tracked expiry and token on success, even when only the token expiry advanced. Keep at most one renewal in flight per lease. Schedule the next renewal against the new earlier expiry. If that earlier expiry did not advance, stop renewing to avoid a loop at the cap. A renewal failure is not a result for a live verb. The node still enforces lease expiry and reports termination on that verb.

## 6. Security invariants

These hold in every phase and every flavour; a change that breaks one is not a v1 change.

1. **No credentials are transferred as workspace or command data.** Only the intended authenticated protocol endpoints receive credentials. The command environment is allowlisted and re-checked on the node. Both sides match only the final path component of a regular file against the deny-list (`.env*`, `*.pem`, `*.ppk`, `*.p12`, `*.pfx`, `id_rsa*`, `id_dsa*`, `id_ecdsa*`, `id_ed25519*`, `.npmrc`, `.npmrc.*`, `credentials*`, `.netrc`, `.git-credentials`, `.pgpass`, `.pypirc`, `.dockercfg`) using ASCII case-insensitive matching. A directory or symlink name is not a filename match. This does not relax symlink confinement or the component-based protection of `.git` and `node_modules` in section 4.2. The `.npmrc` names are denied as registry credential files. `bunfig.toml` is deliberately excluded from the filename deny-list because projects use it for non-credential build and test settings. It is still subject to content scanning, must not contain registry credentials, and is never used by `prepare` for registry settings (section 4.3).

   Both sides scan the raw bytes of transferred file content, including binary files, after decoding any archive, bundle or patch. Also scan the UTF-8 bytes of each `argv` element, `cwd`, each `env` value, `tag` and `repoKey`, and the raw decoded bytes of non-null `stdin`. A credential value is any value containing a match for one of these case-sensitive ASCII patterns. The left boundary on token prefixes excludes embedded substrings such as `task-`:

   ```regex
   (?<![A-Za-z0-9_-])(ll_agt_|ghp_|gho_|ghs_|ghu_|ghr_|github_pat_)[A-Za-z0-9_]{20,}
   (?<![A-Za-z0-9_-])sk-[A-Za-z0-9_-]{20,}
   -----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----
   -----BEGIN PGP PRIVATE KEY BLOCK-----
   (?<![A-Za-z0-9_-])AGE-SECRET-KEY-[A-Z0-9]+
   (?<![A-Za-z0-9_-])(?:AKIA|ASIA)[A-Z0-9]{16}(?![A-Za-z0-9_-])
   ```

   A content hit is tRPC `BAD_REQUEST` on acquire and `reject` during data-plane sync, import, execution or file access. A write-back content hit is `secret-content` in a structured refusal. A denied regular file or protected path is `reject` on import and `denied-path` on write-back. The CLI reports a locally detected hit as `client_error` and must not send the affected request or source, or apply the affected write-back. Never reveal the matching bytes.

2. **Exec needs two factors.** Require the authorized key with OpenSSH `restrict`, `from=` and the forced command on a dedicated data-plane account, and a live lease token. `restrict` disables port, agent and X11 forwarding, PTY allocation and the user rc.
3. **The client credential is `sandbox.*` only.** Use pinned, server-authenticated HTTPS for the control plane. The client credential cannot call workload or model-host procedures, whose free-form binaries amount to remote code execution. The operator bearer is never given to clients; `sandbox.drain` is operator-only.
4. **No credential appears in logs, argv, child stdin, child environment or the workspace.** This applies on both sides and includes the `Authorization` header, control credentials, token-bearing `AcquireResponse` and `sandbox.renew` response bodies, and the SSH stdin header line carrying `execToken`. Do not log or trace those headers or bodies. The exec token is revalidated on each verb and cannot authorize work after the lease ends.
5. **Sandboxes never see operator or node credentials or privileged state.** Keep the operator's HOME, the llamactl kubeconfig, penumbra tokens, gh/git credentials and SSH keys outside sandbox access. On every flavour, restrict the per-node exec HMAC key, control verification keys and trust configuration, lease store and operator bearer to the authorized node service identity. Restrict TLS and SSH host private keys to the authorized embedder transport identities. The control-credential issuing authority is separate from the node-local embedder role. Control-credential signing private keys are never readable by the node service identity or the embedder's node-local transport identities. A standalone single-host deployment cannot provide this separation and is a known custody exception. None of these credentials or privileged state are readable by a sandbox identity, including in standalone. On `darwin-native`, Seatbelt denies file reads outside the toolchain, the slot workspace, the slot's temporary directory and the read-only dependency tree. None of those allowed trees may expose node or operator secrets.
6. **Workspace confinement.** Resolve workspace paths component by component from an open root handle without following symlinks, or perform the operation inside lease isolation as the sandbox identity. Checking a path string then opening it separately is non-conforming. Tar extraction and GC never follow symlinks when creating or deleting entries. `sync-apply` re-validates paths and symlinks and enforces the 512 MiB cap. `fs` never writes protected paths from section 4.2. GC never deletes a workspace held by an active lease.
7. **Write-back only through the client.** Treat the lease's Git repository metadata and object store as untrusted. Produce bundles and patches inside lease isolation only, with system, global and repository config ignored, hooks and fsmonitor disabled, no external diff, textconv or filters, and object integrity checked on read. Never read workspace repository config. The client applies only inside the worktree, never in `.git`, with a matching base hash and without running hooks.
8. **Process and network isolation.** Lease processes are every process in the lease's isolation unit (cgroup, container or VM, or all processes under the per-slot identity on `darwin-native`), not just a process group. Kill all of them on release, expiry and preemption and before any network-enabled step. For `check` and `build`, kill all remaining lease processes on execution completion or timeout before the result trailer. The offered kinds (`check`, `build`, `terminal`, `scratch`) have no external runtime network (Linux: `--network=none`). For `darwin-native`, reserve a non-overlapping loopback port range for each slot. Seatbelt permits bind and outbound traffic only on IPv4 or IPv6 localhost ports in that slot's range and denies all other network. Host services must not bind in any slot range, whether to localhost or a wildcard address. Registry fetch is confined to the short-lived, separate unit in section 4.3, which cannot write the workspace.
9. **Cross-lease isolation (all flavours).** No lease process and no writable state outside the lease's own retained workspace may survive into the next lease in the same slot, container or VM. For `linux-container`, recreate the container for each lease or provide fresh tmpfs mounts for `/tmp`, `HOME` and every other writable path on a read-only root. For `linux-guest`, reset every writable path outside the workspace. For `darwin-native`, delete everything the slot identity can write outside the lease's own retained workspace and kill its launchd jobs. Do not reassign a slot until the reset succeeds. If the reset fails, retire the slot.
10. **Minimum execution privileges (all flavours).** The sandbox UID is distinct from the node service UID and the data-plane SSH account UID. Where an isolation UID maps to a host UID, the mapped host UID must also be distinct from both. In rootless containers run as a nonzero in-container UID mapped to a subordinate host UID, never as container root mapped to the service user. Enforce no-new-privileges and drop all capabilities, or enforce the equivalent restrictions where the backend uses a different privilege model. Do not expose a container or VM runtime socket, `/dev/kvm`, or any host mount except the lease workspace and the read-only dependency tree. Sandbox-local filesystems are not host mounts. A backend that cannot enforce this baseline must not offer the class.

11. **Result export is read-only and confined.** Export (section 10) reads only regular files inside the lease's reserved `.cell-export/` directory, under the confinement of item 6, and never writes the workspace. Export adds no network path: its bytes travel only over the lease's existing SSH data-plane channel. The node re-checks the class export grant on every `export-plan` and `export-read` call, as it re-checks the `gc` maintenance grant, so a class that stops carrying the grant stops export for its live leases. The item 1 filename and content policy applies to every exported byte.

## 7. Decisions made in v1

- **Credential binding.** Use distinct audiences and keys, explicit node and verb grants, pinned HTTPS with header-only bearers and an HTTPS event stream. Nodes verify asymmetric control signatures and use a separate per-node exec HMAC key. Each credential lasts at most 900 s, and an exec token cannot outlast the lease expiry it was issued against. Require restricted forced-command SSH and pin its host key from the control reply. Use unpredictable non-reused lease IDs rather than an extra token generation field. Renewal issues a replacement token without extending the old token's signed expiry. See [ADR 0004](../adr/0004-bind-sandbox-credentials.md) and [ADR 0006](../adr/0006-close-node-service-contract.md).
- **Class policy.** Treat catalogue sizes as guidance, bound agent at 3600 s and scratch at 1800 s idle and 7200 s total, and keep `eval`, `service` and `scratch` Linux-container only. Narrow ADR 0003's `linux-guest` policy to terminal and agent in v1, keeping agent reserved. Keep its `darwin-native` kind restriction with no argv-based exception and isolate native slots from each other. Derive preemptibility from kind and cap priority by client. Scratch runtime network is `none`. Reserve `open` in v1.
- **Reserved kinds and policies.** v1 nodes do not offer `service` or any `brokered` kind (`agent`, `eval`, `macos-ui`). No v1 field or endpoint grants broker aliases or capabilities, and no verb starts or exposes a service. Refuse reserved kinds or runtime network policies with `KindNotOffered`, without policy substitution.
- **Wire naming and status.** Keep `hello` and `exec` and expose `version` and `run` as exact aliases, with `probe` a read-only per-lease check. Check versions before strict decoding and synthesize `ContractMismatch` only on the client. Use one active execution per lease and target it by ID. Treat SSH stdin EOF as a half-close, not a disconnect, and reject extra bytes on non-streaming verbs. Reserve final RC and ERR lines and the output-limit line for the node. Verify the timeout line byte for byte with rc 124, regenerate it at the CLI and neutralize child marker prefixes on both CLI streams. Keep the existing exit and DEFER values. See [ADR 0005](../adr/0005-fix-v1-framing-and-isolation-baseline.md).
- **Minimum execution privileges.** Run with a separate sandbox UID and a nonzero subordinate identity in rootless containers. Deny privilege gain and capabilities. Keep runtime sockets, `/dev/kvm` and extra host mounts outside the sandbox. See [ADR 0005](../adr/0005-fix-v1-framing-and-isolation-baseline.md).
- **CLI defaults.** Map test, typecheck and lint to `check-m` at requested priority 3 and build to `build-m` at requested priority 2. Clamp the CLI timeout to the grant. Build uses the existing non-test code set when enabled. Use the snapshot, toolchain, execution and renewal mapping in section 5.1. See [ADR 0006](../adr/0006-close-node-service-contract.md).
- **Workspace transfer.** Bind a single-use sync plan to a snapshot with file digests and scope workspace reuse by client and kind. Delete every planned removal and compare archive and manifest timestamps at millisecond precision. Use race-safe path confinement, including no-follow tar extraction and GC. Bound transfers and inline data, reject partial or unsafe write-back, and generate exports only inside the lease without trusting workspace Git metadata. `sync-out` defines Git and scratch write-back only. Dataset-result and UI-artifact export need a separate contract rather than an implicit transfer format; that contract is drafted in [section 10](#10-result-export-draft-off-by-default).
- **Dependency preparation.** `linux-container` performs no offline build in v1. Where offline prepare runs in the lease with node-owned settings, never publish its tree to the shared cache. Before an opt-in registry fetch, stop all lease processes. Fetch in a separate short-lived unit that cannot write the workspace, never by enabling registry access in the lease. Keep node-managed dependency trees read-only to the sandbox identity during execution, including under Seatbelt.
- **Exec phase timings.** Carry optional, operator-enabled per-phase exec timings as a fifth trailer field, accepted by every client and diagnostic only. See [ADR 0009](../adr/0009-carry-optional-exec-phase-timings-in-the-rc-trailer.md).
- **Maintenance.** Require a separate grant for GC and limit it to the caller's eligible unleased workspaces. A lease token does not give the caller general node maintenance authority.

## 8. Open issues before publication

[ADR 0007](../adr/0007-linux-container-image-and-dependency-prepare.md) settles the cache-key scope and Prepare network policy for `linux-container`. Section 3.1 lists the sandbox and host OS of each flavour, and section 4.3 leaves the install-script exclusion to operators and clients. [ADR 0004](../adr/0004-bind-sandbox-credentials.md) is accepted and supersedes ADR 0003 in part; the `linux-container` row of [docs/architecture.md](../architecture.md) marks `eval`, `service` and `agent` reserved in v1.

- Define `cacheKey` inputs for flavours other than `linux-container`.
- Define what `offer.toolchains` means across flavours (sandbox and host OS per flavour are in section 3.1).
- On `darwin-native`: prevent `hello.root` from exposing the operator's username or home directory and name the system runtime paths Seatbelt may read; define the `darwin-native` registry fetch unit, or forbid `network.prepare: registry` on flavours other than `linux-container` until it is defined; require port-0 loopback binds to succeed within the slot's port range, or do not offer `darwin-native` for that class.

## 9. Deferred until after production

These items were open in section 8 and were moved to meet the D1 acceptance; they are not normative gaps in v1 wire behaviour.

- Keep the full normative rules in section 4 and make section 6 items 6–8 one-line references. Name `hello`, `version`, `probe`, `exec`, `run` and `signal` in section 4's common-verbs line.
- In a later fixture revision, replace the fixture's `source` path with `penumbra testhost executor (interpreter)`; `exit-table.json` stays byte-unchanged until that fixture revision.

<a id="10-result-export-v11-draft-not-in-force"></a>

## 10. Result export (draft, off by default)

This section is drafted by [ADR 0008](../adr/0008-result-export-declared-output-files.md) and folded into the v1 draft by [ADR 0013](../adr/0013-fold-result-export-into-the-unpublished-v1-contract.md). It is part of v1 under the version string `v1`, with no minor level, and it is off by default: its additions are optional, `check` is the only kind eligible for them, no class sets `export: true`, and `SandboxClass.export` defaults to `false`. Until the implementation (#168) lands and the pre-production security review (#62) signs off on a class that grants export, no node implements or advertises the export verbs. A class that omits `export` and an acquire that declares no `outputs` behave as the rest of this document describes.

### 10.1 Verbs and declaration

```ts
type ExportVerb = "export-plan" | "export-read"; // members of DataPlaneVerb (section 4), granted only as below

type ExportOutputs = {
  paths: string[]; // unique, ascending UTF-8 byte order, regular files inside .cell-export/
  maxBytes?: number; // positive integer, defaults to 536870912, may only be lowered
  maxFiles?: number; // positive integer, defaults to 1024, may only be lowered
};
type ExportPlanFile = { path: string; sha256: string; size: number };
type ExportPlanRequest = Request<"export-plan">;
type ExportPlanResponse = {
  files: ExportPlanFile[]; // ascending UTF-8 byte order of path
  totalBytes: number;
  totalFiles: number;
};
type ExportReadRequest = Request<"export-read", { paths: string[] }>;
type ExportReadResponse = { bytes: number; sha256: string };
```

`outputs.maxBytes` defaults to 536870912, the existing 512 MiB transfer cap, and `outputs.maxFiles` defaults to 1024. A declaration may lower either bound but never raise it above the defaults; a node may configure lower defaults under its own quota.

`sandbox.acquire` gains an optional `outputs: ExportOutputs` field. The node binds the declaration to the lease record, and the lease's signed exec claims carry `export-plan` and `export-read` only when both grant gates pass: the kind is `check`, whose verb eligibility admits the verbs, and the class sets `export: true`. Signed exec claims and a `hello` verb list name both export verbs or neither, and a claim for any other kind never carries them. `SandboxClass` gains an optional boolean `export`, default `false`; a class never exceeds its kind's eligibility. An acquire that declares `outputs` for a kind other than `check` fails schema validation, and one that declares them for a class that does not carry the export grant is a malformed request and fails the `sandbox.acquire` procedure with the standard tRPC `BAD_REQUEST` envelope, which section 4.7 maps to `client_error`. No new control-plane refusal code is introduced. The node re-checks the class export grant on every `export-plan` and `export-read` call, as section 3.5 re-checks the `gc` maintenance grant on each `gc` call, and refuses with `reject` when the class no longer carries the grant.

The node pins one reserved export directory per lease: the workspace-relative directory `.cell-export/`. Declared, planned and selected paths are workspace-relative and must resolve inside `.cell-export/`, component by component from an open handle without following symlinks, as section 4 requires. A path with a denied filename from section 6 or a `node_modules` or `.git` component is not a valid export path. Export reads only from that directory. No export verb adds a network path. A successful `export-plan` is valid only until the lease's next `exec`: any exec after a plan invalidates that plan, because exec can change the workspace underneath it, and a later `export-read` must follow a fresh `export-plan`.

### 10.2 Plan

`export-plan` takes no arguments and requires a ready workspace and exclusive workspace access, like the other workspace verbs; a conflicting live operation is `unavailable`. For each declared path that exists as a regular file inside the export directory, the node computes its SHA-256 and size and lists it in `files`. Declared paths that do not exist are omitted; a computation may produce a subset of its declaration. The node opens each declared path from an open handle without following symlinks and checks the descriptor: only a regular file (S_ISREG) with link count 1 qualifies; hard links, sparse files and special files are refused, and the read is bounded to the size the descriptor reports. A declared path that is not such a regular file, resolves through a symlink, lies outside the export directory, has a denied filename or contains credential content refuses the whole plan with `reject` and no payload. If the planned set exceeds the declared `maxBytes` or `maxFiles`, the plan is refused with `quota`.

### 10.3 Read

`export-read` takes an explicit selection. `paths` must be non-empty, unique, in ascending UTF-8 byte order, and a subset of the paths a successful `export-plan` reported for the lease. A path outside that set, including any path that was not declared at acquire, refuses the request with `reject` and no payload. The node re-validates every selected file as in 10.2, through the same descriptor checks, bounds its read of each file to the size the descriptor reports, and refuses the whole read with `reject` on any policy or confinement failure, and with `quota` if the tar would exceed 512 MiB including PAX overhead.

On success the node writes the structured reply line `{ bytes, sha256 }` first, followed immediately by exactly `bytes` of a PAX tar of the selected files and then closes the SSH write half, the body pattern of section 4.5. Tar entries are the selected paths verbatim, regular files only, with no symlinks, no directory entries and no path outside the selection. Members appear in selection order and carry fixed metadata: mode `0644`, uid and gid 0 and mtime 0, so the same selection of the same bytes always produces the same tar. `sha256` is the digest of the whole tar body. The client verifies the tar digest against the reply, extracts with the section 4 no-follow rules, and verifies each file's digest and size against the plan. A mismatch is a client-side verification failure, not a node result.

### 10.4 Errors

The section 4.7 error precedence and the closed vocabulary are unchanged. `export-plan` and `export-read` map as follows. The plan's `ExportTooLarge` is not a wire code: it is the `over-cap` condition and maps to `quota`.

| Verb                         | Condition                                                                | Error code      |
| ---------------------------- | ------------------------------------------------------------------------ | --------------- |
| `export-plan`                | Planned set exceeds `maxBytes` or `maxFiles`                             | `quota`         |
| `export-read`                | Tar of the selected files exceeds the 512 MiB cap including PAX overhead | `quota`         |
| `export-read`                | Selection names an undeclared or unplanned path                          | `reject`        |
| `export-plan`, `export-read` | Path outside the export directory, symlink entry, or link-resolved path  | `reject`        |
| `export-plan`, `export-read` | Path is a hard link, sparse file or special file                         | `reject`        |
| `export-plan`, `export-read` | Denied filename or credential content in an exported file                | `reject`        |
| `export-plan`, `export-read` | Lease released or expired                                                | `lease_invalid` |
| `export-plan`, `export-read` | Lease preempted                                                          | `preempted`     |
| `export-plan`, `export-read` | Verb not granted for the class                                           | `reject`        |
| `export-plan`, `export-read` | Verb not implemented for this node or class                              | `unavailable`   |
| `export-plan`, `export-read` | Conflicting live operation or unready workspace                          | `unavailable`   |

Rows group conditions that share a code, and the contract package's refusal conditions group them the same way rather than naming each one: `over-cap` covers the declared caps and the tar cap, `symlink-escape` covers a path outside the export directory, a symlink entry and a link-resolved path, `hardlink` covers hard links, sparse files and special files, `credential-content` covers denied filenames and credential content, and `busy` covers a conflicting live operation and an unready workspace. Every condition in a group has the same code, so the grouping changes no reply.

An acquire that declares `outputs` for a class without the export grant fails as a malformed request, as in 10.1. The credential content policy refuses the whole export; matching files are never silently omitted.

### 10.5 Conformance

Conformance data lives in the JSON corpus files under `packages/conformance/corpus/`. This draft ships `corpus/export.json`, which covers at least: an undeclared path in the read selection; the `maxBytes` cap; the `maxFiles` cap; a hard link; a symlink escape; per-file digests that equal the digests of the extracted member bytes, with the tar digest equal to the digest of the tar body, pinned to the bytes the existing PAX writer produces; archive vectors that pin the byte length and digest of the export tar, as the `@cell/contract` export writer produces it, for an empty selection, one file, several files with padding and an empty file, and a path long enough to need a PAX record; export after lease expiry; and an export call on a `check` class that does not set `export: true`, which the per-call grant re-check refuses. Each scenario carries the inputs section 10 needs to reach its refusal — the declaration, the plan totals, the read selection, the workspace layout or the class — and names the verb that section 10.2 or 10.3 refuses at. Each refusal maps to a named code in 10.4. A test also asserts that `check` is the only kind eligible for the export verbs and that no class grants them by default. The implementation issue (#168) extends the corpus with runtime vectors once the verbs exist.

Export is off through one mechanism: `SandboxClass.export` defaults to `false`, and no built-in class, fixture or default configuration sets it. An operator enables it per class, by setting `export: true` on a `check` class in the node's class catalogue, on a node running the v1 draft with section 10 implemented, and only after the implementation (#168) lands and the pre-production security review (#62), which must cover the new verbs and the class field, signs off on that class. This section ships nothing enabled.

### 10.6 Operator audit

Export adds no wire field for audit; the node keeps it auditable in its operator log. At acquire, the log entry for the grant records whether the lease declared `outputs` and, if it did, the declared path count and the `maxBytes` and `maxFiles` bounds in force. Each `export-plan` and `export-read` call then adds one export entry naming the lease, the verb and the outcome (success or the section 10.4 code), with the file count and byte total of the plan or selection and, for a successful read, the tar digest. Refused calls are also counted with the node's other data-plane rejection counters. An entry never records file contents, file paths or credentials (section 6 item 4).
