# Embedding cell

## What an embedder is

The embedder is the process that exposes a node over tRPC and SSE on pinned HTTPS and over an
authenticated SSH forced command. It provisions the node's credential verification keys and exec key,
measures host gate inputs, and owns placement if it manages a fleet. The node library owns contract
enforcement, admission and lease state. The SDK implements the client-side protocol and CLI outcomes.
Use package entry points, not internal modules. See [ADR 0006, Consequences](adr/0006-close-node-service-contract.md#consequences)
and the [sandbox v1 contract](contracts/sandbox-v1.md).

## Node-side wiring

Select an isolation backend with `backendsForPlatform(platform, linuxOptions)` or
`hostBackends(linuxOptions)` from `@cell/backends`. Linux configuration requires a digest-pinned
`imageAllowlist` and an `envAllowlist`. Host paths must be absolute. `envAllowlist` names that the
Podman process could read (such as `STORAGE_OPTS`, proxy variables, or `LD_*`/`PODMAN_*` prefixes)
are refused at backend construction; client values reach the container by env file. Probe the
backend and only advertise classes it can isolate according to contract policy. An unavailable
backend is not a reason to fall back to weaker isolation.

Allow only application-specific variables whose meaning you control. Do not allowlist variables
that select startup files, load code, or change shell or runtime startup behavior. The Linux backend
also refuses shell controls such as `BASH_ENV`, `ENV`, `SHELLOPTS`, `BASHOPTS`, `PS4`, `CDPATH`,
`GLOBIGNORE`, and `POSIXLY_CORRECT` at construction. This list is not exhaustive: review runtime
variables such as `NODE_OPTIONS` and `PYTHONPATH` before adding any new name.

The Linux backend accepts at most 65,536 arguments and 65,536 environment entries, with separate
16 MiB UTF-8 budgets for argv (including terminators) and environment (`NAME=value` lines). These
are admission ceilings, not guarantees that an OS will launch a command of that size. Inline stdin
is limited to 16 MiB and checked before launch. Streamed stdin has no total limit: it is forwarded
under backpressure, so the embedder decides how much to send.

By default the Linux backend creates and starts a lease's container at `createLease`. A lease
that prepares dependencies then pays for two container lifecycles, because prepare replaces that
container with one that mounts the dependency views. Set `lazyLeaseContainer: true` in the Linux
options to defer the create to the lease's first use (first exec, or prepare), which saves one
container lifecycle per lease that prepares dependencies. It is off by default because it changes
when a container exists: a lease that is acquired and never used creates no container, and the
first exec pays the create. Enable it when leases normally prepare dependencies and the
per-lease create latency matters; leave it off to keep the container present from acquire.

The `git-in` verb is off by default. Set `gitImport: true` in the Linux options so terminal and
scratch units offer the hardened bundle importer, set the node's `gitIn` to `on`, and list `git-in`
in `describeDataPlane(...).implementedVerbs`. Each import runs in its own networkless, read-only
container of the lease's image, so the image must provide `/bin/sh` and `git` on `/usr/bin`.
`gitImportConcurrency` (default 2) bounds the imports a backend runs at once, each counted until its
tree is published or that has failed; one past it is refused as `unavailable`, and an import whose
container is not proven removed keeps its place.
See the operator guide's Git-in import section.

The `signal` verb is off by default. Set `execSignals: true` in the Linux options to offer it for
kinds whose invocations run in their own cgroup leaf (not `check` or `build`), and list `signal` in
`describeDataPlane(...).implementedVerbs`. The node implements the verb for a lease only when its
unit can deliver exactly, and `hello` advertises it only then. With the option on, each such
payload leads its own session and process group with SIGINT and SIGQUIT at their defaults, so the
image must provide util-linux `setsid` and GNU coreutils `env` 8.31 or later. A signal freezes the
invocation's leaf, delivers once to the payload's process group and thaws it. It targets only the
live exec with that ID, never a later one, and answers `signalled: false` once that exec has
finished or for an ID the lease never ran.

If a lazy lease's first create or start fails, the backend removes that attempt's container and
the lease goes back to having none, so its next first use creates again. When the removal cannot
be proven, or a Podman command of the attempt could not be proven to have exited, the lease is
retired instead: as with a failed eager create, its slot must not be reused, and releasing the
lease still removes its container.

A registered lease with no container yet is recorded under the backend root (`uncreated-leases/`),
so the backend's live-lease inventory reports it across a node restart and startup does not expire
it as `unit_missing`. The record is synced to disk before `createLease` returns. It is cleared
before any create of the lease's container, whichever run registered it, and when the lease is
released; it is written again when a failed first use leaves the lease with no container. A
container that existed and vanished is still missing. A restarted node runs nothing for a lease
the previous run never used, so when such a lease ends the node calls the backend's
`discardUnusedLease()` to drop its record, and the next inventory frees its slot.

Await `createNodeService(deps)` from `@cell/node` once for the node database. It returns a
`Promise<NodeService>` that resolves only after workspace recovery. If startup recovery fails, it
closes the lease store before rejecting. The service owns one shared lease store, admission queue
and runtime registry. Do not construct a separate `createControlPlane` or `createAdmission` for
the same node. The returned surface is:

```ts
type NodeService = {
  readonly control: ControlPlane;
  handle(input: Omit<HandleDataPlaneInput, "deps">): Promise<number>;
  close(): Promise<void>;
};
```

Supply these groups of `NodeServiceDependencies`:

| Purpose                     | Fields                                                                                                                                                                                                                                                                                                                                                         |
| --------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Node identity and reporting | `node`, `databasePath`, `sshEndpoint`, `hostReport`                                                                                                                                                                                                                                                                                                            |
| Admission                   | `admission.catalogue`, `gateInputs`, `thresholds`, `priorityCap`, `activeLeaseLimit`, `pool`, `poolTotals`, `selectSlot`                                                                                                                                                                                                                                       |
| Authentication and grants   | `controlKeys`, `verifier`, `decodeCredential`, `isOperator`, `execTokenKey`, `execVerbs`, `hasMaintenanceGrant`                                                                                                                                                                                                                                                |
| Runtime and recovery        | `resolveBackend`, `describeDataPlane`, `allowedEnv`, `workspaceRetention`; optional `liveLeaseIds`, `runtimeOptions`, `maxRequestsPerClient`, `maxRequestsPerLease`, `headerBudgetPerClientBytes`, `bodyBudgetBytes`, `bodyBudgetPerClientBytes`, `bodyMinBytesPerSecond`, `bodyRateGraceMs`, `readDeadlineMs`, `maxInspections` and `maxInspectionsPerClient` |

Optional `admission.maxPending` (default 1024) and `admission.maxPendingPerClient` (default 64)
bound queued acquires. An acquire that would have to queue beyond either bound is refused at once
as `ConcurrencyCap`, with `detail` `AcquireQueueFull` or `ClientAcquireQueueFull`. Acquires that
are granted or refused without waiting are not counted. The node bounds queue depth only: the
transport still rate-limits acquire requests.

The node bounds the data-plane requests it holds for one client and for one lease. A request counts
from the call to `service.handle` until it ends, or, if its operation needs exclusive workspace
access, until that operation starts: a lease runs one such operation at a time. `maxRequestsPerClient`
(default 128) is checked before a byte is read, and `maxRequestsPerLease` (default 8) once the token is
verified. `headerBudgetPerClientBytes` (default 128 MiB) bounds the memory allocated for one client's
header lines until their requests end, and half of it bounds one lease. Headers up to 64 KiB do not
count towards it. An explicit budget below 32 MiB therefore refuses the largest header a client may
send. A request past any of these is refused as `unavailable` before its arguments are built and
before any operation starts, so it can be sent again once another request has ended. The counts are
kept per client, within a process, and have no total across clients: one client's requests never
refuse another's. Arguments of a request without a body are built only after the end of its input.

A header line holds at most 16 MiB for `sync-plan`, `exec`, `run`, `attach` and `fs`, whose arguments
can be long, and at most 64 KiB for every other verb. A longer one is refused as a malformed header.

The node reads a header line twice. The first reading, before the token is verified, only checks the
line: its JSON, its nesting, its number of values and its repeated names. Of what the line holds only
the verb and the token become text. The second, after the token is verified and the input has ended,
builds the arguments, and then checks their form. The names of the environment stay data, and any
other name that no request has makes the arguments invalid without becoming a property.

A line over 64 KiB is read in steps of at most 256 KiB, one in each turn of the event loop, so other
work runs between them. The lease is authorized again before each step of the second reading. In
local measurements a step took about a millisecond, and about five for a line of 660,000 distinct
names. The two readings of a full manifest of 100,000 entries took about a tenth of a second together.

Long lines are read one after the other, for all clients in order of arrival and not dealt out per
client, so a long line waits until each one that was ready before it has been read to its end,
whichever client sent that. What one client can have waiting is bounded by its
`headerBudgetPerClientBytes`. A shorter line is read at once and waits
for none of them. Validating a manifest and planning, and checking the arguments, environment and stdin
of a command for credential content, come after these steps and yield as they go. They stop at the
next yield once the lease has ended.

An embedder that passes its own `exec` handler to `handleDataPlane` gets the environment of a command
in `request.args.env` as a list of `[name, value]` pairs, in the order the client sent them. The node
has not applied an allowlist at that point. Refuse every name that is not allowed before making an
object of the list. `ExecOptions.args.env` of `@cell/executor` takes the same list, and its
`runStructuredExec` applies `allowedEnv` first.

Inspections of workspaces are bounded as well, because each holds up to 32 MiB of rows and what is
parsed from them: `maxInspections` (default 8) for the node and `maxInspectionsPerClient` (default 4)
for one client. An inspection past either waits its turn, until its lease ends; it is not refused.
An acquire that could reuse a retained workspace waits for at most a quarter of `unconfirmedGraceS`
and then starts with a fresh one.

The transport must bound what the node cannot see:

- Limit concurrent data-plane sessions per authenticated client, and in total across clients. Up to
  `headerBudgetPerClientBytes` can be held for each connected client, and the operations that run at
  once take many times the size of their headers at their peak. The memory follows the number of
  manifest entries more than their length, so the factor is about nine for full-size manifests and up
  to about eighteen for manifests of many short entries. Eight manifests of 100,000 entries take about
  1 GiB either way, whether their headers hold 118 MiB or 56 MiB. The factor is higher still when
  fewer run at once: allow about 300 MiB for a single manifest of 100,000 entries. Choose the total,
  or a smaller budget, for the memory the host has. A session lasts as long as its command: allow each
  client one per lease and a few more for signals. With OpenSSH, set `MaxSessions` and `MaxStartups`
  for the data-plane account and cap its connections.
- Pass the input through under backpressure. Do not collect a request before calling `service.handle`,
  and buffer no more than a few chunks per session, because the node counts only what it has read.
- Pass the client's end of input on as soon as it arrives, and end the session when `service.handle`
  returns, even if the client is still sending.

Concurrent sync bodies from one client are limited to a share of the node budget, first
reservation included. The budgets also count the memory of an archive's entries, reserved while the
archive is parsed: 1.5 KiB for each entry and each extended header, and twice the PAX metadata. Unless
`bodyBudgetPerClientBytes` is set, the share is the larger of half the budget and the largest apply
(capped at the budget), so one maximal upload always fits. The largest apply is `MAX_TRANSFER_BYTES`
and the entries of the fullest archive, together about 935 MiB, and the default budget is twice that.
Half the budget is therefore a client's share only when the budget exceeds that default; at smaller
budgets one client may hold most or all of it, and setting `bodyBudgetPerClientBytes` explicitly
restores fairness there. An explicit share below what an apply reserves refuses that apply. With a content store, the bytes an apply
reads from it are reserved in the same budgets, together with the body, and held until the install
has ended. Stalled bodies are cut off below a minimum
transfer rate. A `sync-apply` naming an unknown plan, or arriving while the workspace could not be
admitted, is refused before its body is read; admission is checked again after the body. A
`sync-apply` that races an in-flight activity on the same lease is refused (`unavailable`) before
its body is read.

`resolveBackend(flavour, classId)` must resolve the original storage owner for recovery and GC as
well as for new grants. `describeDataPlane(flavour, classId)` supplies the sandbox-visible
`root`, verified `toolchains`, `implementedVerbs` and, if applicable, `prepareNetwork` and
`transferMaxBytes`. Configure retention with `retainS` and `minRetainS`.

At startup and on sweeps, the node uses `IsolationBackend.listLiveLeaseIds()` to reconcile
crash-orphaned slots. Linux lists all lease and lease-owned dependency-fetch containers in the
configured Podman store, including created, paused and exited containers that have not been
removed; either container is evidence that the lease still owns its unit. Inventory evidence is
per lease owner: the node resolves each persisted orphan's original backend from its stored
flavour and class, deduplicating shared backend objects, rather than unioning listings across
every provisionable backend. Another backend's containers or failure therefore neither prove nor
refute this lease's unit. If resolution or listing fails, listing is unsupported, or discovery
exceeds `inventoryTimeoutMs` (default 35,000 milliseconds), that lease's evidence is inconclusive
and its slot stays reserved. The timeout bounds the backend's orphan reclaim and listing together.
At startup the node invokes `reclaimOrphanedUnits()` before listing; if removal fails or times
out, later sweeps retry the reclaim until it succeeds. Embedders can supply an authoritative
`liveLeaseIds()` to override backend listing. Never use an empty set to hide an inventory failure:
a failed backend listing leaves reservations intact, and a sweep reports the failure.

A persisted grant does not prove its first unit creation returned until the node binds its exec
verbs. When a restart inventory cannot see such a grant's unit, the node keeps the slot reserved
until the unconfirmed-grant grace (`unconfirmedGraceS`, default 60 seconds) has elapsed since the
grant committed. The window covers the normal case of a Podman create orphaned by the previous
daemon just before the create published its container, and its cost is that capacity for such a
grant stays reserved for the full window even when the create never completes. It is not a hard
cross-process fence: the residual risk is that an orphaned Podman process can hang beyond the
window and publish afterwards, after the slot has been retired. Do not shorten the grace below the
backend's management timeout. This settle rule also applies to an embedder-supplied lister: even
a snapshot authoritative at invocation time cannot prove that a create spawned before the crash
had not yet published. Dependency exposure uses the same window for replacement creates: the
backend records the durable `unitReplacementAtS` fence immediately before creating the
replacement, so a restart does not free the slot while an orphaned replacement create can still
publish. After the window, only a complete inventory that shows neither the lease
container nor its fetch container clears `cleanupPending`. Call `service.control.wake()`
whenever enabled, draining or gate inputs change. Schedule `service.control.sweep()` to expire
leases, retry unconfirmed cleanup and apply [opt-in lease history retention](operator-guide.md#retention);
see [When expiry takes effect](#when-expiry-takes-effect) for how often.
Supply measured gate inputs, not an admission verdict. The node applies its thresholds and owns
the acquire wait queue. See [§3.4](contracts/sandbox-v1.md#34-refusal-reasons).

### When expiry takes effect

The node has no timer of its own for expiry. A lease that reaches its TTL or its idle limit ends, and
its processes are killed, at the next `service.control.sweep()` or at the next lease-store call that
expires leases, whichever comes first. A sweep and an `acquire` expire every lease that is due. A
call for one client, such as `list` or `renew`, expires only that client's leases, and a lookup that
only reads expires none. Until one of these runs, the processes of a lease that is due keep running
within the unit's resource limits, and a command still ends at its own `timeoutS`. A new verb on a
lease past its expiry is refused either way.

Call `sweep()` every second, and start the next call only once the last one has settled, as
[`examples/embedder`](../examples/embedder/main.ts) does. The interval is the longest that expiry can
lag on an otherwise idle node, plus the time a sweep takes. Keep the loop going after a sweep that
rejects: a rejected sweep says that part of its work is still to do, and the next one tries again.
Monitor the loop as well, because a node whose loop has stopped still serves and still reports
ready: watch that the `sweep` count under `phases` in `service.snapshot()` keeps rising.

### Binding the control plane

Bind tRPC procedures to `control.offer`, `acquire`, `renew`, `release`, `list`, `drain` and
`events`. Each takes `{ bearer, input }`; `events` also takes an abort signal. Enforce the
[§3 transport and SSE framing](contracts/sandbox-v1.md#3-control-plane), rate-limit `acquire` and
cap concurrent SSE streams per authenticated client. The node also enforces
`maxStreamsPerClient` (default 8) and answers an over-limit `events` call with
`TOO_MANY_REQUESTS`, which the transport maps to the tRPC code of the same name. Keep operator
authorization for `drain` separate from client credentials.

Control handlers take input that the transport has already parsed, so the transport bounds it: refuse
a request whose JSON input is over 65,536 bytes as `BAD_REQUEST` before parsing it, for every
procedure, and count the bytes received rather than trusting a declared length. Every valid control
input is far smaller. The data plane parses its own header: the node counts a header's JSON values
and nesting before it builds any of them, and refuses one that holds more than a valid request for
that verb can.

Lease retention removes only a prefix of the event log. The cursor floor is the first event
at or after the cutoff or belonging to a lease that is not eligible for pruning, whichever
comes first. Replay from a retained `lastEventId` is gap-free. Return `BAD_REQUEST` for a
pruned cursor. Surface terminal `BAD_REQUEST` on an open stream only when pruning removes an
event visible to that stream's client after its position; events of other clients do not
overtake it. Do not silently resume at the first retained event. Clients should reconcile with `list`
and subscribe without a cursor for new events.

`service.control.preempt(leaseId)` is a trusted in-process call, not a tRPC procedure, and
must never be exposed to clients. It rechecks eligibility inside the same write transaction
that records the terminal state: the lease must be active, marked preemptible, of a
preemptible kind, and holding a confirmed exec grant. A due expiry wins inside that
transaction and is reported as `expired`. The result is `{ preempted, state }` where `state`
is the lease's state after the call: `active` for an ineligible lease, `released` or
`expired` for an earlier terminal transition, `unknown` for an absent id, and `preempted`
when a preemption is committed — with `preempted: false` marking a retry after a lost
response. The commit is durable: cleanup runs through the node's lifecycle and retries under
`sweep()` until the backend proves the unit gone. Clients observe `preempted`
(data-plane status 69), never `released` or `lease_invalid`.

## Client-side wiring

For one selected node, `createClientDependencies` wires the SDK's pinned HTTPS control mutations
and SSH data-plane adapter. Provision the TLS SPKI pin out of band. The SDK takes the SSH endpoint
and host-key fingerprint from the authenticated acquire reply. For an in-process adapter, override
both `control` and `connect`, using `createExchangeConnect(exchange)` for the latter. A
`DataExchange` receives a verb and its stdin byte stream and returns `{ rc, stdout, stderr }`.
Pass the stream through to `service.handle` with trusted identity and collect its output bytes.
The [example](../examples/embedder/README.md) shows the overrides.

```ts
const deps = createClientDependencies({
  stateDir,
  fs,
  nodes: [{ endpoint, bearer, spkiPin }],
  sshBinary,
  identityFile,
  writeStdout,
  writeStderr,
  onSigterm,
});
const rc = await runClient(argv, deps);
```

Supply a root-confined `ClientFileSystem` that does not follow symlinks, including in the root
path. The SDK exports the interface, not an implementation. For roots that can change during an
operation, use filesystem primitives that confine each operation relative to a trusted root handle.
Write temporary transfer files with mode `0600` in a private directory and remove them after use.

The state directory holds `client.json` with `{ client, repositories: [{ worktree, repoKey,
untracked? }], execEnv? }`. List each allowed absolute worktree with its opaque repository key.
`untracked` is an optional list of exact paths, empty by default. `execEnv` supplies explicit
name/value pairs, not a copy of the host environment. The node enforces its own allowlist.

The factory's `readLocal` honors a `remote-heavy.disabled` entry in the state directory before
reading source. The factory sets `disabled: false` and the SDK never reads environment variables.
Wire the `PENUMBRA_REMOTE_HEAVY=0` kill switch from [§5, rule 9](contracts/sandbox-v1.md#5-client-cli-exit-and-stderr-contract)
at the embedder boundary through a `disabled` override or a `deferPolicy` returning `"disabled"`.

A runner that freezes the worktree before executing can pass `capturedSource` to the factory:
`{ root, tracked, untracked }` names an immutable directory of captured bytes plus the
worktree-relative paths Git tracked and the non-ignored untracked paths at capture time.
Enrollment still matches the `run` `--worktree` argument — the captured root never becomes the
identity — and source bytes come only from `capturedSource.root`; Git is never consulted and
the enrolled worktree is never read. The captured untracked inventory is intersected with the
enrollment's exact allowlist, so a capture cannot widen authorization. `readLocal` fails closed
on a malformed, duplicated or tracked-and-untracked inventory entry, on an entry that escapes
or hides a protected path segment, and on a captured root that equals, sits inside or contains
the enrolled worktree.

```text
run --worktree <abs> --cwd <rel> --class test|typecheck|lint|build
    --local defer --shadow never [--timeout <s>] --tag <tag> -- <argv...>
```

One `runClient` invocation handles one candidate. `test`, `typecheck` and `lint` request
`check-m`; `build` requests `build-m`. It returns the child's exit code for a completed command,
64 for usage, 75 with `llamactl sandbox: DEFER <reason>` on stderr when no authoritative result is
available, or 124 with the verified timeout marker for a remote timeout. A child's own 64, 75 or 124
does not acquire a synthetic marker. See [§5 and §5.1](contracts/sandbox-v1.md#5-client-cli-exit-and-stderr-contract)
for marker bytes and interpretation.

`runClientOutcome(argv, deps)` runs the same single-candidate protocol and invokes the configured
output sinks at the same points, but resolves to `RunClientOutcome`. Its `rc` is the exit code above,
`deferReason` is the classified defer reason or `undefined` for usage and authoritative child results,
`deferRefusal` is present only when the run deferred on the node's refusal of a data-plane request and
carries the node's own code (several codes share the `client_error` reason), and `stdout` and `stderr` are copies of the text successfully written to those sinks (including CLI cache, defer and
timeout markers). Each stream copy is independently bounded to a UTF-8 prefix of at most 16 MiB;
`stdoutTruncated` and `stderrTruncated` report truncation. The bound applies only to the returned
copies, never to forwarding into the caller's sinks. `runClient` is the thin CLI-compatible wrapper
over this outcome and returns only `rc`.

### Applying a write-back

`applyWriteBack` brings the reply to a `sync-out` ([§4.5](contracts/sandbox-v1.md#45-git-transfer-and-workspace-file-access))
into the client repository. Nothing in the SDK calls it, and the node does not serve `sync-out` yet.

```ts
const result = await applyWriteBack({ git, root, leaseId, response, body, fs, signal });
```

Pass the reply line parsed with `SyncOutResponseSchema` and every byte that followed it. `git` and
`root` are absolute paths. `fs` is the `ClientFileSystem` above; its `withPrivateFile` is called
with the repository's absolute Git directory as the root, so the temporary file never appears in the
work tree.

| `outcome`  | Meaning                                                                              |
| ---------- | ------------------------------------------------------------------------------------ |
| `applied`  | The bundle passed every check. `ref` is new and points at `head`.                    |
| `none`     | The lease has no changes. Nothing was written.                                       |
| `refused`  | The node refused the write-back. `refused` lists its reasons. Nothing was written.   |
| `rejected` | The client refused the reply. `reason` is a fixed code and never quotes the content. |

An applied bundle creates only `refs/cell/out/<lease>`. `HEAD`, branches, tags, the index and the
work tree stay as they were, and no hook runs. Review the ref, then merge or check it out yourself.
An existing ref is never replaced: delete it before applying another write-back of the same lease.

The bundle must advertise exactly one ref, named `refs/cell/out/<lease>`, at the reply's `head`, and
its only prerequisite must be the reply's `base`, which the client must already hold as an ancestor
of `head`. The complete tree of every new commit is checked, not only the changed paths: a protected
path, `.gitmodules`, a submodule, a link that leaves the tree, a credential filename or credential
content rejects the whole bundle, even if a later commit removes it or the base already held it.
Protected names, credential filenames and link targets are compared as a case-insensitive filesystem
would. The first two are compared as NTFS would too, without trailing dots or spaces and without a
`:` stream suffix. A link is therefore also refused if a component matches an entry only after
folding case or Unicode form, or if any directory above it holds a subdirectory or link that differs
from a sibling only in that way. Commit messages are checked for credential content too.

Except for the depth of a chain, each limit below covers the whole bundle, not one tree or one
commit. It is checked while the work is counted, before more is kept, and a bundle over a limit is
`rejected` as `oversized`. The first five apply before Git imports the pack, so none of its objects
is stored.

| Limit                                                                | Value     |
| -------------------------------------------------------------------- | --------- |
| Objects in the pack                                                  | 1,000,000 |
| Inflated streams of the pack                                         | 512 MiB   |
| Objects of the pack once its deltas are applied                      | 512 MiB   |
| Deltas in one chain                                                  | 250       |
| The client's own objects that deltas name as bases                   | 256 MiB   |
| Commits between `base` and `head`                                    | 100,000   |
| Distinct commits, trees and blobs of the new commits' complete trees | 1,000,000 |
| Bytes of those objects                                               | 512 MiB   |
| Bytes of the distinct trees among them                               | 64 MiB    |
| Entries of those trees                                               | 1,000,000 |
| Bytes of the distinct link targets                                   | 16 MiB    |
| Steps to resolve links                                               | 4,194,304 |

In addition, the tree of any one commit may expand to at most 1,000,000 files and directories and
512 MiB of files, a path may hold 4096 bytes, a link target 4096 bytes, and a link may pass through
40 links. A step is one entry of a tree on a link's path, one directory above it, one component of a
target or 64 bytes of one.

An ordinary repository stays far below these limits. An unusually large one meets the tree entries
first: a directory with many entries is counted again in every commit that changes it, so 20 commits
that each change a directory of 50,000 files reach the limit. If names average more than about 39
bytes, the bytes of the trees run out before their entries. Next come the 512 MiB of distinct
objects, because the files of `base` count too, and the 256 MiB of bases, if changed files are
large: one file over 256 MiB is enough. Git writes delta chains of 50 by default, so a node must not raise `pack.depth` above 250.

At all limits together the call is estimated to need about 2.5 GB in the client process, besides
`body`. The memory of the Git processes it starts is not counted in that.

A delta may name its base by object only if the client holds that object, at the size the delta
declares, and the pack does not hold it too. Git writes thin bundles this way. The client adds those
bases to the pack itself before the import, after checking the checksum of the pack it received.

The limits bound the work of a call, not its time. Pass `signal`, for example
`AbortSignal.timeout(ms)`, to set a deadline: an abort kills the running Git command, and the call
throws the signal's reason without creating a ref. It takes effect while Git runs, not while the
client itself is parsing or scanning, and no longer once the ref is being created.

The scratch `git-patch` format is not supported and is `rejected`. Objects of a bundle that fails
after import can stay in the object store, unreferenced, until Git prunes them. If the import itself
fails, Git can leave its temporary file, `objects/pack/tmp_pack_*`, which `git prune` removes too.
Each such reply can add one file of at most the size of its pack and the bases added to it. The call
throws only when Git, the repository or `fs` itself fails, or when `signal` aborts it.

## Credentials and the forced command

- **Control credentials.** Use asymmetric signatures and provision only public verification keys on
  the node. Each control key binds `issuer`, `keyId`, `algorithm`, `clients` and `nodes`.
  `decodeCredential` extracts the claims bytes and key ID. `verifier.verify` uses the configured
  issuer, key and algorithm and returns only the exact bytes covered by a valid signature.
  `createEd25519CredentialVerifier` and `createEd25519CredentialDecoder` from `@cell/node` are a
  reference pair for Ed25519 keys; [their source](../packages/node/src/ed25519-credentials.ts)
  states the bearer encoding they fix. The node validates the strict claims and grants. The
  lifetime must satisfy `0 < exp - iat <= 900` seconds. At verification, `iat <= now + 30` and
  `now < exp`. The issuing authority keeps its signing keys separate from node and transport
  identities. See [§3.2](contracts/sandbox-v1.md#32-client-credential).
- **Exec tokens.** Provision a separate, per-node HMAC-SHA256 exec key of at least 256 bits. Never
  reuse a lease ID under the same key, even after restart or GC. If non-reuse cannot be preserved,
  rotate the key and stop accepting the previous one before issuing leases. See
  [§3.5](contracts/sandbox-v1.md#35-lease-bound-exectoken).
- **SSH boundary.** Use one SSH exec per verb. The `authorized_keys` entry sets `restrict`,
  `from=` for approved addresses and a forced command under a dedicated data-plane account. That
  entry fixes one client ID in trusted server configuration. Use that ID for
  `HandleDataPlaneInput.clientId`, never a value from the caller, environment or
  `SSH_ORIGINAL_COMMAND`. Pass only the requested verb as the command and reach the node service
  over a local channel restricted to the data-plane account. Send the `execToken` only in the
  first SSH stdin line. See [§4](contracts/sandbox-v1.md#4-data-plane-protocol-v3).
- **Credential handling.** Carry the control bearer in the HTTPS Authorization header, never a URL.
  Keep credentials out of logs, argv, child stdin and environment, and the workspace. Do not trace
  credential-bearing control headers, grant or renew replies, or the SSH header line. See
  [§6](contracts/sandbox-v1.md#6-security-invariants).

## Error mapping

Control handlers return `ControlResult<T>`: `{ ok: true, data }` or
`{ ok: false, error: { code, message } }`. An admission refusal is a successful procedure reply
with `{ ok: true, data: { ok: false, reason, detail } }` (and optional `retryAfterMs`). Preserve
that distinction in the transport.

| Control failure                                                                              | SDK outcome                      |
| -------------------------------------------------------------------------------------------- | -------------------------------- |
| `UNAUTHORIZED`, `FORBIDDEN`, `BAD_REQUEST`                                                   | `DeferError("client_error")`     |
| `INTERNAL_SERVER_ERROR`, other tRPC errors, connection, TLS, pin or malformed reply failures | `DeferError("transport")`        |
| tRPC `NOT_FOUND` for an unsupported `sandbox.*` procedure                                    | `DeferError("ContractMismatch")` |

`NOT_FOUND` is a transport-level case handled by the SDK's HTTPS adapter, not a member of the
in-process `ControlResult` error union. Version mismatch also maps to `ContractMismatch`.
Classify tRPC errors by `error.data.code` on HTTP and the equivalent code on an SSE
`serialized-error` frame, not by status or message alone.

Data-plane SSH exits are 0 for a successful non-execution verb or the child's rc for a verified
execution result. A final protocol error line carries a code and matching status. Status 65 covers
`reject`, `lease_invalid` and `quota`. Status 69 covers `unavailable`, `tool_missing` and
`preempted`. Do not forward those protocol statuses or lines as check results. The SDK reports the code
as `refusal` on its `DeferError`. After `unavailable` on a verb other than `exec` or `run`, the same
request can be sent again after a pause, within a bound the caller sets, or another candidate tried;
for those two it does not prove that the command never started. See
[§4.7](contracts/sandbox-v1.md#47-errors-refusal-and-result-precedence) for precedence and terminal
mappings, including SSH establishment failure as `ssh`.

`DeferReason` includes all node refusal reasons plus these client outcomes:

- Node refusals are `SandboxDisabled`, `KindNotOffered`, `ClassUnknown`, `FlavourUnavailable`,
  `ToolchainMissing`, `PoolMemoryExhausted`, `CpuQuotaExhausted`, `ConcurrencyCap`,
  `HostMemoryHeadroomLow`, `LoadHigh`, `SwapHigh`, `DiskLow`, `InodesLow`, `OnBattery`,
  `ThermalHigh`, `InferenceGuardClosed`, `ClientQuotaExceeded` and `Draining`.
- Client outcomes are `ContractMismatch`, `transport`, `preempted`, `client_error`, `ssh`,
  `disabled`, `repo_not_allowed` and `toolchain_unsupported`.

## Service error codes

`@cell/node` exports `NodeServiceError` and its `LeaseStoreError` subclass; `@cell/backends`
exports `BackendConfigError`. `NodeServiceError` extends `TypeError` and `BackendConfigError` extends `Error`;
both carry a `code` from a closed string-literal union (`NodeServiceErrorCode` and `BackendConfigErrorCode`).
Switch on `code`, not on message text. `LeaseStoreError` narrows `code` to the lease-store subset:
schema and open failures keep their existing, more specific codes and their `found` and `supported`
fields. Structural SQLite failures keep SQLite's own error shape and `code` rather than being wrapped;
the node does not replace an existing database.

| Error                | Code                         | Raised when                                                                                                                                                              |
| -------------------- | ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `NodeServiceError`   | `INVALID_CONFIGURATION`      | Embedder-supplied service, admission, control-plane or dependency-retention configuration fails validation. Correct the configuration; an unchanged restart fails again. |
| `NodeServiceError`   | `LEASE_STORE_CORRUPT`        | A stored lease row, admission, grant snapshot or lease event fails validation. Keep the node fenced and verify or quarantine the store.                                  |
| `LeaseStoreError`    | `schema-newer-than-build`    | The lease database schema is newer than this build supports.                                                                                                             |
| `LeaseStoreError`    | `schema-version-invalid`     | The lease database schema version is malformed.                                                                                                                          |
| `LeaseStoreError`    | `LEASE_STORE_EMPTY`          | The lease database file exists but is empty.                                                                                                                             |
| `LeaseStoreError`    | `LEASE_STORE_MISSING`        | A provisioned lease database is missing.                                                                                                                                 |
| `LeaseStoreError`    | `LEASE_STORE_NO_SCHEMA`      | The database file holds no lease schema.                                                                                                                                 |
| `LeaseStoreError`    | `LEASE_STORE_ORPHAN_SIDECAR` | A database sidecar exists without its database.                                                                                                                          |
| `LeaseStoreError`    | `LEASE_STORE_UNVERIFIABLE`   | Filesystem or opening checks cannot verify the lease state.                                                                                                              |
| `BackendConfigError` | `INVALID_OPTION`             | A Linux backend option, including a helper entry path, ownership or mode, fails validation.                                                                              |
| `BackendConfigError` | `HELPER_ENTRY_REQUIRED`      | The Linux backend runs in source mode in a compiled or bundled host.                                                                                                     |
| `BackendConfigError` | `HELPER_DISPATCH_MISSING`    | `helperEntry` is set but the host entry never installed `runCellHelperIfRequested`.                                                                                      |
| `BackendConfigError` | `HELPER_ENTRY_MISMATCH`      | `helperEntry` does not match the running executable or bundle script.                                                                                                    |

The lease-store recovery steps are in the [rollback runbook](runbooks/rollback-and-dr.md).

## GC and close

Send GC via `service.handle` as the `gc` verb, with a first stdin line containing
`{ "verb": "gc", "execToken": "<lease token>", "args": {} }` followed by LF and EOF. The verb
must be implemented and granted, and `hasMaintenanceGrant(clientId)` must authorize the trusted
client. It collects only that client's retained, eligible unleased workspaces, never those held
by an active lease. The reply is `{ removed, bytes, inodes }`. See
[§4.6](contracts/sandbox-v1.md#46-garbage-collection).

After a successful acquire, attempt release in `finally`, even when a later step fails.
Renew when less than `ttlS / 3` remains before the earlier of lease expiry and the token's signed
`exp`. Replace the tracked expiry and token together on success. Keep only one renewal in flight
and stop renewing when that earlier expiry does not advance. `runClient` handles renewal and
release for its candidate. A release or cleanup failure does not replace a final result.

At shutdown, stop accepting transport work and stop scheduling sweeps, then await
`service.close()`. It memoizes the close promise. The service first aborts new data-plane work
and closes the control plane, waking and settling pending operations. It then shuts down the
runtime registry and waits for tracked data-plane activity, records the units confirmed stopped,
and closes the lease store in `finally`.

A unit removal that fails is not final. While the process lives, each later sweep, and the close
above, asks the backend again until the removal is proven; calls that arrive while an attempt runs
share it. That includes the unit of a creation that failed, when `createLease` rejects with
`UnitRemovalUnproven`. The Linux backend does so after a failed start whose unit it could not
remove, and after a create command that ended without the engine's answer, such as a timeout, when
the unit could not be shown to be gone or could still appear. A creation that needs its slot
retired and offers no removal stays pending until the process ends. A proven removal clears
`cleanupPending`, but a slot retired by a failed attempt stays retired.

## Retry and placement

The candidate loop belongs outside `runClient`. The independently versioned
[llamactl placement profile](embedders/llamactl-placement-v1.md) defines candidate order, down
marks and retry eligibility around the first execution header byte. `runWithCandidates` in
`@cell/sdk` implements it as an opt-in helper; nothing in cell calls it. The fleet layer supplies
the candidates in order, and the function never chooses or sorts them. The embedder supplies:

- `attempt`, which runs one candidate from acquire to release and returns its result or failure.
  A `RunClientOutcome` alone is not enough to build a failure: it reports `client_error` for both
  retryable and terminal causes, and does not say whether an execution header byte was sent.
- The current time and the down marks of earlier invocations. The report returns the updated
  marks to keep in memory, and in `drifted` the nodes to raise a version drift alert for.

`placement.retryAfterExec` is off unless set. Placement is not part of the node contract. Never
retry a final check result or infer that the child did not run from a transport failure.

## Not stable yet

All six workspace packages are private (`private: true`), version `0.0.0`, and export raw
TypeScript. The `@cell/*` packages are not published to any registry. Embedders consume a vendored
snapshot pinned to a recorded cell source commit. See [Consuming cell](#consuming-cell) and
[ADR 0007](adr/0007-linux-container-image-and-dependency-prepare.md#consequences). ADR 0006 is
proposed, and sandbox v1 is a draft pending conformance.

The node does not export `loadExecTokenKey`; supply authorized key material as
`NodeServiceDependencies.execTokenKey`. The SDK leaves filesystem confinement, the environment
kill switch and candidate policy to the embedder. The example uses ephemeral credentials and
in-process adapters. It does not provision production transports or demonstrate elevated
maintenance access.

## Consuming cell

Nothing is published. The consumer vendors a snapshot of an exact cell commit. From a cell
checkout with the exporter, run:

```sh
bun scripts/export-snapshot.ts export --out <snapshot-dir> --commit <cell-sha>
```

The output directory must be empty or absent and outside the cell checkout. Export reads Git
objects at the selected commit, not local edits. The snapshot contains:

```text
cell-snapshot.json
verify-snapshot.ts
LICENSE
images/Containerfile
packages/<package>/package.json
packages/<package>/README.md (where tracked)
packages/<package>/src/
packages/contract/fixtures/sandbox-v1/exit-table.json
packages/backends/fixtures/seccomp/{check-build.json,terminal.json,NOTICE,LICENSE.Apache-2.0}
```

The five packages are `@cell/backends`, `@cell/contract`, `@cell/executor`, `@cell/node`, and
`@cell/sdk`. The optional test suite `@cell/conformance` is not part of the runtime snapshot.
Register the vendored packages as members of the consumer's Bun workspace. The exporter copies
package manifests and source byte for byte. Internal `workspace:*` dependencies bind to those
members without `file:` or `link:` specs. An exact `0.0.0` would not guarantee the workspace
copy. The packages stay private and export raw `.ts` entry points. The backends `imports` map
needs no rewrite because its targets ship under `src/`. Relative `.js` specifiers in the source
work with both NodeNext and Bundler resolution.

The manifest records `schema` (`cell-snapshot/v1`), the full source `commit`, and the
`packages` with their names, versions, and paths. Its `files` array includes each file's path,
size, and raw-byte `sha256`, including the verifier but not the manifest itself. The
`treeDigest` hashes the sorted list of file hashes and paths.

Pin the cell commit and `treeDigest` outside the snapshot. Pass both to the copied verifier
in the consumer's CI from the snapshot directory:

```sh
bun verify-snapshot.ts . --commit <cell-sha> --tree-digest <tree-digest>
```

Exit 0 means the snapshot matches and prints `treeDigest <hex>` so you can record it. Exit 1
reports drift, including a pinned digest mismatch or added, removed, or modified paths. Exit 2
means invalid usage, an absent or malformed manifest, or a commit mismatch. The commit SHA and
tree digest use 40 and 64 lowercase hex characters, respectively.

This check detects only accidental drift in the vendored files. It is not a tamper-proof
attestation because both the manifest and the verifier live inside the snapshot. The verifier
ignores `node_modules` directories and links at every depth and does not vouch for dependency
resolution.

### Reproducing a snapshot and checking its age

The verifier cannot catch a hand edit whose author also regenerated the manifest. To catch it,
re-derive the snapshot from cell itself. From a cell checkout that contains the recorded commit,
run:

```sh
bun scripts/snapshot-check.ts reproduce <snapshot-dir>
```

The command reads `commit` from the snapshot's `cell-snapshot.json`, exports that commit into a
temporary directory and compares both trees byte for byte, manifest included. Exit 0 prints
`identical <cell-sha> treeDigest <hex>`. Exit 1 lists every differing path as `added`, `removed`
or `modified`, relative to the vendored directory, and adds a `treeDigest` line when the digests
differ. Exit 2 means invalid usage, an absent or malformed manifest, or a commit that the checkout
does not have. Exit 3 means the checkout could not export the recorded commit at all: the deny list
in its `.private-identifiers` matched, a required file is missing, or Git failed. Exit 3 prints
`cannot export <cell-sha> with this checkout` and the reasons to stderr, and no per-path diff. Like
the verifier, it skips `node_modules` directories and links. It reads only local Git objects and
needs no network or `bun install`.

The command runs the exporter from the current checkout on the old commit, not the exporter as it
was at that commit. Its include rules, package list, manifest format and deny list all come from
the checkout. A later change to any of them can make an older snapshot report drift (exit 1) or fail
to export (exit 3) even though nobody edited it. When that happens, rerun the check from a cell
checkout at the recorded commit to see whether the snapshot itself changed.

To see how far a snapshot has fallen behind, run:

```sh
bun scripts/snapshot-check.ts staleness <snapshot-dir> [--ref <rev>] [--json]
```

`--ref` defaults to `HEAD`, which is the default branch in a fresh clone. The text output names
the recorded commit and its committer date, then the number of commits it is behind and ahead of
the ref:

```text
snapshot <cell-sha> committed 2027-01-15T09:30:00+00:00
behind 12, ahead 0 of HEAD at <ref-sha>
```

`--json` prints the same data under the schema `cell-snapshot-staleness/v1` with the fields
`commit`, `committedAt`, `ref`, `refCommit`, `behind` and `ahead`. A snapshot of the ref itself
reports `behind 0`. A nonzero `ahead` means the recorded commit is not on the ref, for example a
snapshot of a branch that was never merged. The command exits 0 whatever the counts are; the
embedder decides what is too old.

This sample weekly job for GitHub Actions runs both checks against a snapshot vendored under
`vendor/cell`. It fails when the snapshot does not reproduce or is more than 50 commits behind.
Adjust the path and the threshold, and pin the actions as your repository does:

```yaml
name: cell snapshot
on:
  schedule:
    - cron: "17 6 * * 1"
  workflow_dispatch:
permissions:
  contents: read
jobs:
  snapshot:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v7
        with:
          path: embedder
      - uses: actions/checkout@v7
        with:
          repository: frozename/cell
          path: cell
          fetch-depth: 0
      - uses: oven-sh/setup-bun@v2
        with:
          bun-version: 1.4.3
      - name: Reproduce the vendored snapshot
        working-directory: cell
        run: bun scripts/snapshot-check.ts reproduce ../embedder/vendor/cell
      - name: Report snapshot age
        working-directory: cell
        run: |
          bun scripts/snapshot-check.ts staleness ../embedder/vendor/cell
          behind=$(bun scripts/snapshot-check.ts staleness ../embedder/vendor/cell --json | jq .behind)
          test "$behind" -le 50
```

`fetch-depth: 0` is required: both checks need the recorded commit and, for `staleness`, the
history between it and the ref.

Use Bun 1.4.3, `@types/bun` 1.4.3 or newer, and a TypeScript configuration with Bun types that
covers the vendored files. Older Bun types do not accept the SDK's `proxy: false` fetch option.
Pin zod to exactly 4.6.7 to share one copy and preserve schema identity and `ZodError`
`instanceof` checks across packages.

For source checkouts and vendored source, no helper configuration is needed. The Linux backend runs
`bun --no-env-file <helper>.ts` as before. Run the service from a directory without a `bunfig.toml`
preload. Source-mode argv does not include `--config=/dev/null`, so a preload in the service's
working directory can run inside the namespace for non-streaming helper launches.

Compiled and bundled hosts must set `helperEntry` or Linux backend construction fails with
`configure helperEntry`. The host entry file must statically import only
`@cell/backends/helper-entry`. Its first statement after the import must await
`runCellHelperIfRequested()`, and only then may it dynamically import the real main. Otherwise,
host module side effects can run inside the helper namespace.

- **Compiled.** Build with
  `bun build --compile --no-compile-autoload-dotenv --no-compile-autoload-bunfig <entry.ts> --outfile <bin>`.
  Both autoload flags are required. Set `helperEntry: { executable: process.execPath }`.
- **Bundled.** Build with `bun build --target=bun`. Run
  `<abs bun> --no-env-file --config=/dev/null <host.js>`. Set
  `helperEntry: { executable: process.execPath, script: Bun.main }`. The backend requires the paths
  to match the running executable and entry script exactly.

Install the executable as 0755, preferably owned by root, or by the service user. A root-owned
0700 executable is not reachable inside the namespace and is rejected. For a bundle, the script must
also be readable inside the namespace. Neither path may have symlink components. All ancestors
must be searchable, owned by root or the service user, and neither sticky nor group- or
world-writable. Upgrade by atomic rename, then restart the service. After replacement, helper
launches fail closed as unavailable until the service restarts on the new image.

[`helper-entry-compile.test.ts`](../packages/backends/test/linux/helper-entry-compile.test.ts)
builds compiled and bundled hosts on macOS and Linux and runs both helpers through the launcher’s
argv outside `podman unshare`. It checks that the working directory’s `.env` and `bunfig.toml`
preload have no effect, that replacing the installed entry fails closed, and that construction
refuses a missing `helperEntry`, an unwired entry, and a bundled entry without `script`.

[`helper-entry-compiled.test.ts`](../packages/backends/test/linux-real/helper-entry-compiled.test.ts)
runs a compiled host through a full lease lifecycle and dependency fetch with rootless Podman on
Ubuntu CI. It checks self-dispatch under `podman unshare` and verifies that replacing the executable
blocks further helper launches. This coverage leaves bundled execution under Podman and root-owned
installs untested.

Build the Linux container image from `images/Containerfile` and configure it by digest as
`name@sha256:<digest>`.

To update the snapshot, export the new commit, replace the vendored directory, and commit the
new manifest with the updated files in the same change.

### Comparing two snapshots

Before moving a pin, compare the snapshot closures of the commit you vendor now and the commit
you want. From a cell checkout that has both commits:

```sh
bun scripts/snapshot-impact.ts compare <base-sha> <head-sha> [--json]
```

Both arguments are full lowercase 40-character commit SHAs. The command reads Git objects only,
through the exporter's own file selection, content validation, and manifest. If either closure
fails the exporter's scan, the comparison refuses it rather than printing a report. It writes
nothing, creates no tags, and runs nothing from either commit. It exits 0
with a report, 2 for invalid usage or an unknown commit, and 1 for any other failure. A changed
closure is not an error; read the `impact` line.

The text report has a fixed shape. `base` and `head` show each commit and its `treeDigest`. The
`impact` line is the highest level found. Then comes one `scope` line per package in name order,
followed by `root` for files outside any package. A scope lists its `version` change, the
top-level `package.json` fields that changed, and one line per changed path:
`<added|removed|modified> <kind> <impact> <path>`. The text report escapes control characters
in paths as `\xNN`. `--json` prints the same data under the schema `cell-snapshot-impact/v1`,
with original path values unless redacted.

| Level     | Meaning                                                                                  |
| --------- | ---------------------------------------------------------------------------------------- |
| `none`    | The closure is identical.                                                                |
| `docs`    | Only `README.md`, `LICENSE`, or a `package.json` edit that changes no manifest field.    |
| `runtime` | Added or modified `src/*.ts`, a version-only `package.json` change, or the verifier.     |
| `review`  | A removed source file, any other `package.json` field, a contract fixture, or the image. |

A reorder of conditions in `exports` or `imports` counts as a manifest field change because
it can change resolution.

A `scope` line ending in `via <package>` means the package depends on one that changed at
`runtime` or `review` level. Its behavior may change even if its own files did not. That
propagation follows `dependencies`, `peerDependencies`, and `optionalDependencies` on
`@cell/*` packages. Each chain must exist in at least one pin; edges from different pins
are not combined. These hints do not raise the overall `impact`.

The level is a path-based triage, not proof of compatibility. It cannot see that a modified
source file changed an exported type, so read the `review` and `runtime` paths before pinning.
It also says nothing about the contract as a whole; see [Checking the contract effect](#checking-the-contract-effect).
In either format, report values that match the exporter's private-identifier rules or the
operator deny-list in `.private-identifiers` print as `[redacted]` (`[redacted-path]` for paths).

### Checking the contract effect

The impact level cannot tell you whether the contract changed. Three things that define the
contract sit in different places:

- `docs/contracts/` holds the versioned document. It is outside the snapshot closure, so a change
  there leaves the closure identical and `compare` reports `none`.
- `CONTRACT_VERSION` is in `packages/contract/src/index.ts`, and the schemas are under
  `packages/contract/src`. These are in the closure, but a change to them is classified `runtime`,
  the same level as a bug fix in `@cell/executor`.
- A contract fixture change is `review`, but a behaviour change that needs no fixture change is not.

So `runtime` alone does not say whether the contract changed, and `none` or `docs` does not say it
stayed the same. Always check these on both SHAs, from a cell checkout that has both commits. The
commands only read Git objects. `--no-pager` keeps them non-interactive, and adding `--exit-code`
to a `diff` makes it exit 1 when the paths differ.

```sh
# 1. The contract documents, which the closure does not include.
git --no-pager diff --stat <base-sha> <head-sha> -- docs/contracts/
git --no-pager diff <base-sha> <head-sha> -- docs/contracts/

# 2. CONTRACT_VERSION on each side.
git --no-pager grep -n 'CONTRACT_VERSION =' <base-sha> -- packages/contract/src/index.ts
git --no-pager grep -n 'CONTRACT_VERSION =' <head-sha> -- packages/contract/src/index.ts

# 3. The full contract package source, schemas included.
git --no-pager diff --stat <base-sha> <head-sha> -- packages/contract/src
git --no-pager diff <base-sha> <head-sha> -- packages/contract/src

# 4. The contract fixtures.
git --no-pager diff <base-sha> <head-sha> -- packages/contract/fixtures
```

Read the results together:

- **All checks unchanged.** Other `runtime` paths in `@cell/node`, `@cell/executor`,
  `@cell/backends` or `@cell/sdk` can still change behaviour the contract describes.
  Run `@cell/conformance` to test that behavior for the pins under test.
  A head-only run does not test old clients against the new node.
- **`CONTRACT_VERSION` differs.** This is a new contract version. Expect a new `sandbox-vN.md` under
  `docs/contracts/`. A client and a node on different versions refuse each other
  (`ContractMismatchError` in the SDK, `ContractMismatch` as a defer reason), so the node side and
  every client of it must move together. The consumers' pinned conformance tests must move to the
  new version too. A node serves two versions only if the newer document says so.
- **Same version, but the document, contract source or a fixture changed.** Check whether contract
  behaviour changed. In a draft, that can happen without a bump, but consumers that rely on the
  changed behaviour must re-run their conformance fixtures, and the note must say so. After
  publication, a behaviour change without a bump breaks the
  [versioning policy](contracts/README.md#versioning-policy): treat it as a blocker and take it to
  the maintainers. A wording-only change to the document needs no bump.
- **The document changed but no schema did.** Either the change is editorial or the document and
  the schemas now disagree. Read the diff to tell which.

### Snapshot-worthy commits and tags

A commit is worth a snapshot when an embedder would want to vendor it as a pin. These are the usual
reasons:

- The closure changed. `compare` against the previous snapshot reports `runtime` or `review`, so
  the `treeDigest` differs in a way that affects behaviour.
- The contract changed: a new `CONTRACT_VERSION`, or any change found by the checks above.
- A fix that embedders need, such as a security or data-safety fix.
- A commit that completes a slice, is reachable from `main` and has passed `bun run check:ci`.

A commit whose impact is `none` or `docs` is not worth a snapshot on its own. A change under
`docs/contracts/` alone is the exception: it never moves the closure, but the checks above decide
whether embedders need to act on it.

A tag is optional. If a maintainer adds one, any readable scheme works. For example, name it after
the date (`snapshot-2027-01-15`) or after the contract version and a counter (`snapshot-v1-3`).
Cell does not require either, and the name carries no meaning to the tooling. Resolve a tag to the commit before comparing:

```sh
git rev-parse --verify '<tag>^{commit}'
```

Consumers pin a commit SHA and a `treeDigest`. A tag is only a readable name for a commit that is
already pinned; it does not replace the SHA. The comparison works the same with a tag target's SHA,
and `compare` never creates or moves a tag.

### Impact notes

When recording a pin change, whether in a tag message, release notes or the consumer's update
commit, include an impact note:

1. Run `compare` from the previously pinned SHA to the new one.
2. Paste the `base`, `head` and `impact` lines, plus the `scope` blocks that are not `none`.
3. State the new `treeDigest` from the export or from `verify-snapshot.ts`.
4. Record the result of each contract check above: the `docs/contracts/` diff, `CONTRACT_VERSION`
   on both SHAs and the `packages/contract/src` diff. Say "unchanged" when it is.
5. For every `review` path, say in a sentence what a consumer must do. A fixture or `exit-table`
   change also needs the contract version and conformance notes that the
   [contract policy](contracts/README.md) requires.
6. List `via` scopes so consumers of the dependent package know to retest.
7. Record which client and node pins were tested and the results. State whether the pinned
   conformance tests must move, and whether node and clients must be updated together or
   mixed-pin compatibility is still unverified.

Keep identifiers out of the note. It carries only SHAs, digests, package names and repository
paths. An example, with placeholders for the values you paste in:

```text
Pin change: <base-sha> -> <head-sha>

base <base-sha> <base-tree-digest>
head <head-sha> <head-tree-digest>
impact runtime
scope @cell/contract runtime
  modified source runtime packages/contract/src/schemas/<file>.ts
scope @cell/node none via @cell/contract

New treeDigest: <head-tree-digest>

Contract checks
- docs/contracts/: sandbox-v1.md changed (new refusal detail documented)
- CONTRACT_VERSION: v1 on both SHAs
- packages/contract/src: one schema file changed

Consumers
- No fixture or exit-table change, so no `review` paths.
- The contract is still a draft. The pinned v1 conformance fixtures passed with both the
  client and node at <head-sha>.
- @cell/node depends on @cell/contract: retest anything that embeds it.
- Old-client/new-node compatibility is unverified. Test the client at <base-sha> against
  the node at <head-sha> before relying on a staggered update.
```
