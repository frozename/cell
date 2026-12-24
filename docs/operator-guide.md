# cell: operator guide

This guide is for the person who runs a cell node: installing it, configuring it, upgrading it, rolling it back, keeping disk use bounded, rotating credentials and reading the node's snapshot. It is generic. It names no host, fleet or deployment. Read [product.md](product.md) for what cell is, [architecture.md](architecture.md) for the layers and [embedding.md](embedding.md) for the wiring of an embedder.

cell has no standalone daemon and no configuration file. A node is a library, `@cell/node`, composed by an embedder process. The embedder owns the transports, the credential issuing authority and any fleet placement. The operator's configuration is therefore the `NodeServiceDependencies` object the embedder passes to `createNodeService`. This guide documents that object key by key. It does not define a separate schema.

## Install

1. Install the pinned Bun release named by `packageManager` in `package.json`. cell runs only under Bun; there is no Node, npm, yarn or pnpm path.
2. Check out the release you intend to run and run `bun install`. Every dependency is pinned exactly, and the packages export raw TypeScript, so there is no build step and no `dist/` directory to deploy.
3. On Linux, provide rootless Podman and build or pull the pinned sandbox image from [`images/Containerfile`](../images/Containerfile). Reference the image by digest in the backend's image allowlist. The macOS backends report themselves unavailable, so a macOS host cannot run work yet.
4. Provision, outside cell and before the first start: an absolute state directory for the lease database (the node writes the database, its SQLite sidecars and a `.provisioned` marker there; see [Rollback](#rollback)), the control credential verification keys, the per-node exec key (at least 32 bytes) and the list of environment names a sandbox may receive.
5. In the embedder, await `createNodeService(deps)` once per node database. It resolves after startup recovery. If it rejects, publish neither transport. Schedule `service.control.sweep()` and call `service.control.wake()` as described in [embedding.md](embedding.md).

Run no heavy job to verify an install. Reading the `health()` result and the snapshot (see [Reading health](#reading-health) and [Reading the snapshot](#reading-the-snapshot)) is enough to confirm the node came up.

On Linux, targeted invocation stop requires a readable host Yama `/proc/sys/kernel/yama/ptrace_scope` value of at least `1`. The backend checks this during the capability probe and when proving a targeted stop. The host's `ptrace_scope` must stay at `1` or higher while the node runs; a change applies only to new proofs. The backend probe also tests whether it can place an exec in its own cgroup and prove that cgroup empty on stop. Readiness alone does not confirm targeted stop support. The `detail` returned by the Linux backend's `probe()` is the diagnostic: the embedder can inspect it or record it in its operator logs. If the invocation boundary is unavailable, terminal and scratch commands run without the per-invocation gate. Stopping a launched command then stops and starts the whole unit. The backend also uses this recovery when it cannot prove a targeted stop. Recovery preserves the workspace but ends other work in the unit and clears its scratch mounts. The lease cannot serve during recovery and is retired if recovery fails. Check and build commands keep their existing whole-unit cleanup. The backend reserves launched exec IDs until lease release, including across unit recovery. It accepts at most 4,096 invocation registrations per lease; requests cancelled before launch do not consume that allowance.

## Configuration keys

`NodeServiceDependencies` is declared in [`node-service/types.ts`](../packages/node/src/node-service/types.ts). It combines three sources: keys declared there, the control-plane keys it inherits from `ControlPlaneDependencies` (minus `units`, which the node supplies itself) and five data-plane limits it picks from `DataPlaneDependencies`. The `admission` key is a nested object with its own keys, listed last. Each key below links to the source file that declares it. A key not listed here is not configuration.

### Node identity and state

| Key                                                              | Meaning                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| ---------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [`node`](../packages/node/src/control-plane/types.ts)            | The node name bound into credentials and exec tokens. Control credentials are valid only for nodes they list.                                                                                                                                                                                                                                                                                                                                                                                         |
| [`databasePath`](../packages/node/src/control-plane/types.ts)    | The lease database file. Keep it, with its `-wal`, `-shm` and journal sidecars and the `<databasePath>.provisioned` marker the node writes beside it, in restricted storage with its own backups.                                                                                                                                                                                                                                                                                                     |
| [`epochSeconds`](../packages/node/src/control-plane/types.ts)    | Optional clock override in epoch seconds. Leave it unset outside tests.                                                                                                                                                                                                                                                                                                                                                                                                                               |
| [`sshEndpoint`](../packages/node/src/control-plane/types.ts)     | Returns the data-plane endpoint a client is told to connect to for a flavour.                                                                                                                                                                                                                                                                                                                                                                                                                         |
| [`hostReport`](../packages/node/src/control-plane/types.ts)      | Reports the host's OS, architecture, CPU count, host identity and guard values in the offer.                                                                                                                                                                                                                                                                                                                                                                                                          |
| [`initialDraining`](../packages/node/src/control-plane/types.ts) | Start the node draining. A draining node refuses new acquires. Use it for a controlled start during an upgrade.                                                                                                                                                                                                                                                                                                                                                                                       |
| [`onLog`](../packages/node/src/control-plane/types.ts)           | Optional sink for schema-validated JSON log lines. Delivery is asynchronous and not awaited.                                                                                                                                                                                                                                                                                                                                                                                                          |
| [`onDiagnostic`](../packages/node/src/control-plane/types.ts)    | Optional sink for node diagnostics such as a failed acquire rollback. Alert on it.                                                                                                                                                                                                                                                                                                                                                                                                                    |
| [`onWorkspaceAdopt`](../packages/node/src/node-service/types.ts) | Optional node-internal telemetry for workspace reuse. It is not a lease event and not part of the wire protocol.                                                                                                                                                                                                                                                                                                                                                                                      |
| [`execTimings`](../packages/node/src/node-service/types.ts)      | Diagnostic per-phase exec timings: `off` (default), `local` or `trailer`. `local` adds an `exec` line per exec to `onLog` and the `exec` section to the snapshot (see [Reading the snapshot](#reading-the-snapshot)). `trailer` also appends the phases to every RC trailer ([§4.4](contracts/sandbox-v1.md#44-execution-attachment-and-cancellation)). Enable `trailer` only once every client of the node parses that field: an older client rejects the trailer and defers the run as `transport`. |
| [`monotonicMs`](../packages/node/src/node-service/types.ts)      | Optional monotonic clock in milliseconds for exec timings. It defaults to `performance.now`. Leave it unset outside tests.                                                                                                                                                                                                                                                                                                                                                                            |

### Authentication and grants

| Key                                                                 | Meaning                                                                                                     |
| ------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| [`controlKeys`](../packages/node/src/control-plane/types.ts)        | Trusted issuer public keys, one entry per key. See [Key shapes](#key-shapes) and rotation below.            |
| [`verifier`](../packages/node/src/control-plane/types.ts)           | Verifies a credential's signature with the configured key and returns only the signed claims bytes.         |
| [`decodeCredential`](../packages/node/src/control-plane/types.ts)   | Splits a bearer credential into its claims bytes and key ID without trusting it.                            |
| [`isOperator`](../packages/node/src/control-plane/types.ts)         | Decides whether a bearer is the operator, which alone may drain. Keep it separate from client credentials.  |
| [`execTokenKey`](../packages/node/src/control-plane/types.ts)       | The per-node secret that signs and verifies lease-bound exec tokens. At least 32 bytes. See rotation below. |
| [`execVerbs`](../packages/node/src/control-plane/types.ts)          | Selects the data-plane verbs granted for a kind, class and client. Clients never pick their own verbs.      |
| [`hasMaintenanceGrant`](../packages/node/src/node-service/types.ts) | Decides whether a client holds the separate maintenance grant that `gc` requires, checked on each call.     |
| [`allowedEnv`](../packages/node/src/node-service/types.ts)          | The environment names a sandbox may receive. The node re-checks the list; no credential belongs in it.      |

### Runtime, backends and recovery

| Key                                                                   | Meaning                                                                                                                                                                                                                   |
| --------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [`resolveBackend`](../packages/node/src/node-service/types.ts)        | Returns the isolation backend that owns a flavour and class, including for recovery and GC of older grants. Return one object per mechanism.                                                                              |
| [`describeDataPlane`](../packages/node/src/node-service/types.ts)     | Supplies the sandbox root, verified toolchains, implemented verbs and two optional limits for a flavour and class. See [Key shapes](#key-shapes).                                                                         |
| [`runtimeOptions`](../packages/node/src/node-service/types.ts)        | Optional per-lease backend options: the image and a callback for the remaining workspace storage. See [Key shapes](#key-shapes).                                                                                          |
| [`liveLeaseIds`](../packages/node/src/node-service/types.ts)          | Optional authoritative inventory override. Never return an empty set to hide a failed listing.                                                                                                                            |
| [`inventoryTimeoutMs`](../packages/node/src/node-service/types.ts)    | Per-backend bound for live-unit discovery. The default is 35 seconds; do not lower it below the backend's management timeout.                                                                                             |
| [`onInventoryDiagnostic`](../packages/node/src/node-service/types.ts) | Optional sink for inventory-only diagnostics, such as an orphan whose backend cannot be resolved. It is separate from `onDiagnostic`, whose event set is unchanged.                                                       |
| [`unconfirmedGraceS`](../packages/node/src/control-plane/types.ts)    | Age after which an unbound grant is released and create-inventory doubt ends. The default is 60 seconds. Do not set it below the backend's management timeout; see [After an unclean restart](#after-an-unclean-restart). |
| [`workspaceReuse`](../packages/node/src/node-service/types.ts)        | Cross-lease workspace reuse: `off` (default), `revalidate-only` or `on`.                                                                                                                                                  |
| [`workspaceReuseStorage`](../packages/node/src/node-service/types.ts) | Storage isolation gate for reuse. Absent means report mode, where reuse is allowed. See [Key shapes](#key-shapes).                                                                                                        |
| [`gitIn`](../packages/node/src/node-service/types.ts)                 | The `git-in` import: `off` (default) or `on`. `on` provisions terminal and scratch classes and serves `git-in` for a lease whose backend unit offers a hardened importer. See [Git-in import](#git-in-import).            |

On Linux, each invocation is placed in its own cgroup before its command runs. The backend allows
20 seconds from the exec client's start until it finds the invocation's process, and a fixed 4
seconds for the placement write after that. On a host that starts many invocations at once under
heavy load, set `CELL_INVOCATION_DISCOVERY_TIMEOUT_MS` in the node process environment to an
integer from 1000 to 300000 milliseconds; any other value fails backend construction.

### Retention

| Key                                                                 | Meaning                                                                                                                |
| ------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| [`workspaceRetention`](../packages/node/src/node-service/types.ts)  | `retainS` and `minRetainS` in seconds, with `minRetainS` no greater than `retainS`. See [GC retention](#gc-retention). |
| [`dependencyRetention`](../packages/node/src/node-service/types.ts) | Opt-in owner that removes claimed dependency-cache generations. Enable it only for an isolated cache.                  |
| [`leaseRetentionDays`](../packages/node/src/node-service/types.ts)  | Positive integer days for ended lease history retention. Defaults to the environment setting, then off.                |

Set `CELL_LEASE_RETENTION_DAYS=30` in the node process environment to opt in to lease history retention.
Use a positive integer; **30 days** is the recommended starting point. Leave it unset to disable
pruning by default; an explicitly empty value is invalid. Embedders can override the environment with the `leaseRetentionDays`
service option.

Each `service.control.sweep()` prunes a bounded number of pages. Startup can also prune a bounded
number once the optional indexes exist; the first sweep builds them. That one-time build scans the
existing lease and event history, so its cost grows with the retained backlog. The indexes are built
as independent steps before page deletion, outside the pruning write transactions, and never block
startup readiness. With retention off the node creates none of these objects. Retention does not schedule
workspace GC. A lease is eligible only after it has ended, its cleanup has finished, the retention
window has elapsed, and GC has proved that its workspace, staging residue, publish marker and
applicable slot binding or hold are gone. A receipt that only records a missing tree is not proof.

Retention deletes only a prefix of the node's event log. The first event at or after the cutoff,
or the first event belonging to a lease that is not eligible, whichever comes first, sets the
cursor floor. Everything from that event onward stays, even older events from reclaimed leases.
A retained cursor replays without gaps. A pruned `lastEventId` returns `BAD_REQUEST`. An open
stream terminates with the same code only when pruning removes an event visible to that stream's
client after its position; pruning another client's events does not overtake it. Reconcile current
lease state with `list` and subscribe without `lastEventId` for new events; this does not recover
missed history.

### Transport limits and streams

| Key                                                                    | Meaning                                                                                                            |
| ---------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| [`bodyBudgetBytes`](../packages/node/src/data-plane/types.ts)          | Node-wide limit on reserved sync-apply bytes. The default is 1 GiB.                                                |
| [`bodyBudgetPerClientBytes`](../packages/node/src/data-plane/types.ts) | Reserved sync bytes one client may hold. By default the larger of half the budget and the largest single transfer. |
| [`bodyMinBytesPerSecond`](../packages/node/src/data-plane/types.ts)    | Minimum sustained sync-apply body rate once the grace ends. The default is 1 MiB/s.                                |
| [`bodyRateGraceMs`](../packages/node/src/data-plane/types.ts)          | Grace before the rate floor applies. The default is 5 seconds.                                                     |
| [`readDeadlineMs`](../packages/node/src/data-plane/types.ts)           | Time allowed separately for a request header and for body framing. The default is 60 seconds.                      |
| [`eventPageSize`](../packages/node/src/control-plane/types.ts)         | Events returned per page of a `sandbox.events` stream. The default is 64.                                          |
| [`pollMs`](../packages/node/src/control-plane/types.ts)                | Polling interval for event streams and the default admission scheduler. The default is 250 milliseconds.           |
| [`maxStreamS`](../packages/node/src/control-plane/types.ts)            | Optional maximum lifetime of one event stream, in seconds.                                                         |
| [`maxStreamsPerClient`](../packages/node/src/control-plane/types.ts)   | Concurrent event streams per client before `TOO_MANY_REQUESTS`. The default is 8.                                  |

Sync-apply reservations are wire-byte reservations. The node data plane buffers a body once, hands ownership of that buffer to archive parsing, and keeps file payloads as views of the single copy through validation and the installation handoff; archives supplied through the public in-process API are still defensively copied. Reference local peak-RSS growth was about 1.01x the 64 MiB body and 1.001x the opt-in 512 MiB body, so no additional body-copy multiplier is needed in the reservation.

### Admission keys

`admission` is the nested object on `NodeServiceDependencies`. The node supplies `databasePath`, `epochSeconds`, `snapshot` and `activeLeaseCount` itself, so they are not configurable here. Provide measured gate inputs, not a verdict: the node owns the thresholds and the acquire queue.

| Key                                                                                 | Meaning                                                                                                                                                  |
| ----------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [`admission`](../packages/node/src/control-plane/types.ts)                          | Groups the node's admission settings, detailed in the rows below.                                                                                        |
| [`admission.catalogue`](../packages/node/src/admission.ts)                          | The offered kinds, classes and flavours. The node narrows it to what a backend can provision.                                                            |
| [`admission.gateInputs`](../packages/node/src/admission.ts)                         | Returns fresh load, host memory, swap and guard measurements on every admission evaluation.                                                              |
| [`admission.thresholds`](../packages/node/src/admission.ts)                         | Node-owned limits: host memory reserve, load, swap and the optional disk, inode, power and thermal gates. See [Key shapes](#key-shapes).                 |
| [`admission.scheduler`](../packages/node/src/admission.ts)                          | Optional wait and wake clock for the queue. The default polls every `pollMs`, 250 milliseconds unless set.                                               |
| [`admission.priorityCap`](../packages/node/src/admission.ts)                        | Required function from a client to the highest priority it may use, an integer from 0 to 3. The node supplies no default; see [Key shapes](#key-shapes). |
| [`admission.activeLeaseLimit`](../packages/node/src/admission.ts)                   | Required maximum of active leases per client, a non-negative integer. A client at the limit is refused with `ClientQuotaExceeded`.                       |
| [`admission.hostFacts`](../packages/node/src/admission.ts)                          | Host facts for the configured disk, inode, power and thermal gates. Required when one is set. See [Key shapes](#key-shapes).                             |
| [`admission.onMeasurementError`](../packages/node/src/admission.ts)                 | Called when a gate measurement fails. Alert on it.                                                                                                       |
| [`admission.maxPending`](../packages/node/src/admission.ts)                         | Most acquires queued at once across all clients. The default is 1024.                                                                                    |
| [`admission.maxPendingPerClient`](../packages/node/src/admission.ts)                | Most acquires one client may have queued at once. The default is 64.                                                                                     |
| [`admission.pool`](../packages/node/src/admission-service.ts)                       | The pool name that leases are accounted against.                                                                                                         |
| [`admission.selectSlot`](../packages/node/src/admission-service.ts)                 | Chooses the slot for a granted class and flavour.                                                                                                        |
| [`admission.poolTotals`](../packages/node/src/control-plane/types.ts)               | The pool's total slots, memory and CPU quota.                                                                                                            |
| [`admission.unmeasuredCommitmentsGiB`](../packages/node/src/control-plane/types.ts) | Optional host memory committed outside the gate measurements.                                                                                            |

A request that would have to wait is refused at once with `ConcurrencyCap` when a queue bound is full, whatever check failed first. The per-client bound is checked before the node-wide bound, and the `detail` is `ClientAcquireQueueFull` or `AcquireQueueFull`. Clients must not depend on the detail strings. Requests granted or refused without waiting do not count against either bound. Both keys must be non-negative integers, and a bound of zero refuses every request that would have to wait. See [§3.4](contracts/sandbox-v1.md#34-refusal-reasons).

### Key shapes

These are the nested shapes the tables above only name. The source file for each is linked, and `test/operator-guide.test.ts` checks the top-level keys, not these fields.

- **`admission.thresholds`** ([`AdmissionThresholds`](../packages/node/src/admission-gates.ts)). Invalid values throw `TypeError` at construction.
  - Required: `hostMemoryReserveGiB` (finite, at least 0), `maxLoad1` (finite, at least 0) and `maxSwapPct` (0 to 100).
  - Optional gates: `minDiskGiB` (refuses with `DiskLow`), `minInodesPct` (0 to 100, `InodesLow`), `requireAc` (boolean, `OnBattery`) and `maxThermal` (`nominal`, `fair`, `serious` or `critical`, `ThermalHigh`). A gate that is left unset is not evaluated.
- **`admission.hostFacts`** returns `freeDiskGiB`, `freeInodesPct`, `onAc` and `thermal`. `onAc` and `thermal` may be absent. It is required when any optional gate is set; construction throws without it. A call that throws, or returns facts that fail validation, fails closed: the request is refused with the first configured gate's reason. Absent `thermal` fails a configured `maxThermal` with `ThermalHigh`, and absent `onAc` fails `requireAc` with `OnBattery`.
- **`admission.priorityCap(client)`** is called for every eligible acquire. The effective priority is the lower of the request's priority and the returned cap. The contract says a client with no configured cap is capped at zero ([§3.3](contracts/sandbox-v1.md#33-lease-procedures)), but the node does not supply that default: your function must return `0` for such clients. A return that is not an integer from 0 to 3, or a throw, fails the acquire as a provider failure.
- **`controlKeys`** is a list of [`ControlCredentialKey`](../packages/node/src/credentials.ts) entries: `issuer`, `keyId`, `algorithm` (`EdDSA`, `ES256`, `ES384`, `ES512`, `PS256`, `PS384`, `PS512`, `RS256`, `RS384` or `RS512`), `clients` and `nodes`. The last two list the client and node names the key may vouch for. Give a replacement key a new `keyId`.
- **`describeDataPlane(flavour, classId)`** returns [`NodeServiceDataPlaneConfig`](../packages/node/src/node-service/types.ts): `root` (absolute sandbox path), `toolchains`, `implementedVerbs`, and two optional fields.
  - `prepareNetwork` is `none` or `registry`. It takes effect as `registry` only when the class's own `network.prepare` is also `registry`; otherwise the node uses `none`. Leave it unset unless dependency preparation needs the registry.
  - `transferMaxBytes` lowers the per-transfer limit for that lease. It can never raise it above the contract maximum of 512 MiB.
- **`runtimeOptions(lease)`** may return `image`, which must be on the backend's allowlist and can be omitted only when the allowlist has one entry, and `workspaceStorageRemaining`, a callback returning `{ bytes, entries }` that the backend reads before each workspace installation.
- **`workspaceReuseStorage(flavour, classId)`** returns `{ required, limit }` or `undefined`. `limit` is `enforced`, `separated`, `unenforced` or `undefined`. Reuse is skipped for the lease only when `required` is true and `limit` is neither `enforced` nor `separated`; returning `undefined` allows reuse.

## Git-in import

`git-in` is off by default and needs three settings, all of them opt-in:

1. `gitIn: "on"` in the node dependencies. Terminal and scratch classes are then provisioned and offered on a backend that imports for them; with it off they are filtered out of the catalogue.
2. `gitImport: true` in the Linux backend options, so terminal and scratch units offer the hardened importer. The lease image must provide `/bin/sh` and `git` on `/usr/bin`, as the pinned sandbox image does. With `gitIn` on and `gitImport` left false, the backend reports that it imports for no kind, so terminal and scratch classes stay out of the catalogue and a node that offers nothing else reports not ready.
3. `git-in` in `describeDataPlane(...).implementedVerbs` and in the verbs `execVerbs` grants for those kinds.

Each import runs once, outside the lease's container, in a short-lived, networkless, read-only container of the lease's image with no host mount, Git's system, global and repository config and hooks disabled, and `index-pack --strict` and `fsck --strict` over every object. The host parses the bundle header and walks the checked tree itself, and publishes it through the same plan and apply path as a client sync, so the transfer limit, the node body budget, the workspace storage budget and readiness fencing all apply. A refused bundle reaches the client as `reject` with the reason in the message, for example `Git bundle refused: denied-path`, and counts in `gitInRejects`. An importer that cannot run, for example because Podman fails, is `unavailable`. A tree the importer accepts but the workspace synchronization then refuses, for example for a link rule, reaches the client as the generic `Invalid workspace synchronization` reject rather than a `Git bundle refused` reason. A terminal or scratch lease that has not yet imported has no workspace row, so a node restart ends it. A release, expiry or preemption during an import stops the import container and removes it, so it does not wait for the importer's 120-second timeout.

Each import holds its bundle and up to `maxExpandedBytes` plus 16 MiB of importer output (about 528 MiB by default) in the node process, outside any cgroup, and runs its own container with 2 GiB of memory and one CPU that is not charged to the lease's limits. The node body budget counts only the wire bundle, and a compressed bundle can expand far past it, so the Linux backend runs at most `gitImportConcurrency` imports at once (default 2) and refuses one past that as `unavailable`. Size the host for that many imports beside the leases it runs: about 0.5 GiB of node memory and 2 GiB of container memory each.

To turn the import off again, drain the node until no terminal or scratch lease is active, set `gitIn` back to `off` (or omit it) and `gitImport` back to `false`, and restart. Terminal and scratch classes are then no longer offered, and no unit offers an importer.

## Upgrade

1. Drain: start no new work on the old build. Have the operator drain the node (or restart it with `initialDraining`) and let running leases finish or expire. Check `health()`, which reports `draining` once the drain has taken effect, and the snapshot.
2. Stop every writer: the service, the sweeper and any backup job.
3. Take an offline, byte-for-byte copy of the whole state directory, including the lease database with its `-wal`, `-shm` and journal sidecars and its `.provisioned` marker. Verify the copy and record which build it belongs to. The new build migrates the lease database in place on its first start, and the migration is forward-only, so this copy is the only schema-downgrade path.
4. Check out the new release and run `bun install`. Compare the new `NodeServiceDependencies` against your configuration: a new required key fails typecheck in the embedder.
5. Start the node with its previous routing still disabled. Confirm startup recovery finished, `health()` reports `ready: true` (see [Reading health](#reading-health)), and the snapshot counters and phase timings are sane. Then enable traffic for a small cohort before the rest.

## Rollback

Switch the embedder's routing for new work back to the previous execution path first; cell never falls back to weaker isolation. Rolling back the binary is a different matter because the lease schema is forward-only. An older build refuses a migrated database with `schema-newer-than-build`, and `createNodeService` rejects, so neither transport starts.

Do not delete the database to get past that refusal: a database that goes missing while its `.provisioned` marker remains, or an orphan sidecar without its database, is refused at startup (`LEASE_STORE_MISSING`, `LEASE_STORE_ORPHAN_SIDECAR`), but removing the marker too, losing the whole state directory or swapping in another valid database cannot be detected and needs external verification (see Known gaps in the runbook). Do not copy the pre-upgrade copy over current state: it is stale and can resurrect ended leases or free slots that were retired afterwards. Keep routing on the previous path, preserve the migrated state, and follow [rollback-and-dr.md](runbooks/rollback-and-dr.md) for a clean rebuild or, if sign-off makes it unavoidable, a serving downgrade. A serving downgrade requires invalidating every grant the restored image could revive, which means rotating the exec key and the control credentials as in the next sections.

## After an unclean restart

A node that crashed, or was stopped with leases running, can leave units behind. A started node is not a finished inventory: `createNodeService` still resolves when a backend listing fails or times out, and a sweep that returns does not prove reconciliation happened. Use this order, and take the detail from the runbook's incident procedure and its steps for reconciling from backend inventory in [rollback-and-dr.md](runbooks/rollback-and-dr.md):

1. Read `health()` and the snapshot. A nonzero `orphanUnits` means startup found units with no active lease after reconciliation; a nonzero `leakedSlots` means capacity is held back.
2. Keep calling `service.control.sweep()` on its schedule. Each sweep retries reconciliation and frees a slot only when the backend's evidence is complete and does not list the unit.
3. Leave the old grants alone for the settle window, `unconfirmedGraceS` (60 seconds by default). A grant that had not bound its exec verbs may have a container create still in flight from the previous process, so a listing that omits the unit is not proof of absence until the window has passed. Do not shorten the window below the backend's management timeout (30 seconds for the Linux listing). The window is a time fence, not a cross-process one.
4. Never return an empty set from `liveLeaseIds` to hide a failed listing. A unit the listing still shows keeps its capacity reserved. cell never removes a listed lease unit, so fence the scope and have a backend operator remove it.
5. With the Linux backend's `lazyLeaseContainer` on, a lease the previous run acquired but never used has no container, only a record at `uncreated-leases/cell-<id>` under the backend root. The listing reports the lease live from that record, so startup keeps it active. When that lease is released, preempted or expires, the node asks the backend to drop the record, and the next sweep records the unit as stopped and frees the slot. A row that stays cleanup-pending while `podman ps --all` lists no `cell-<id>` container means the record could not be removed: check that the backend root is writable, and let the following sweeps retry. Never delete the record of a lease that is still active: the next sweep would end it as `unit_missing`.
6. Expect a dependency-fetch container to remain while its same-ID lease container is still listed, even if that lease container is exited, with one exception: the first dependency fill's readiness sweep deliberately removes an interrupted fetch container beside its same-ID lease container. After that readiness sweep, reclaim skips the fetch container before dispatching removal while the lease container is listed, the skip does not count as reclaimed, and a later sweep retries once the lease container is gone. After fencing the scope, have a backend operator remove the lease container and let the next sweep reclaim the fetch container, or remove the fetch container and its `cell.fetch-<id>-tmp` and `cell.fetch-<id>-home` volumes directly.
7. A dependency-fetch cleanup can also fail closed inside a live process. If the management child that removes a fetch container or one of its volumes does not exit, cell keeps that lease ID's removal reservation rather than reusing the name. `beginFetch`, lease release and probe cleanup wait at most 60 seconds for that reservation and then fail; the reservation is not released by the timeout. If the child's exit proof is lost rather than merely pending, cleanup fails at once. Do not restart straight into the same backend scope to clear the reservation: it is process-local, but the child may still be mutating storage. Drain and stop writers, fence the backend scope, find the stuck rootless Podman removal child and wait for it to finish. If it cannot finish, keep the scope fenced, stop the embedder and the child, then have a backend operator remove `cell.fetch-<id>` and its `cell.fetch-<id>-tmp` and `cell.fetch-<id>-home` volumes or prove them absent. Restart only after that proof; the next sweep retries ordinary reclamation.
8. Do not start a node, even on a copy of the state, with a backend pointed at the original backend scope: startup reclaim can remove dependency-fetch containers there and end rows.

## GC retention

Garbage collection never deletes a workspace held by an active lease. Two keys control what else it removes.

- [`workspaceRetention`](../packages/node/src/node-service/types.ts) sets `retainS`, the seconds an unleased workspace is kept after its lease ended, and `minRetainS`, the shorter floor for pressure-driven collection. `minRetainS` may not exceed `retainS`; the node rejects an invalid policy. The `gc` verb applies `retainS`: a client with the maintenance grant can trigger it for its own eligible workspaces. Pressure-driven collection with `minRetainS` is node-internal, and the node service does not schedule it, so the embedder cannot rely on it to free disk. Retained workspaces are what makes reuse fast, so a larger `retainS` trades disk for speed.
- [`dependencyRetention`](../packages/node/src/node-service/types.ts), when set, makes `service.collectDependencies(minimumAgeS)` available. The call asks the owner to remove dependency-cache generations older than `minimumAgeS` seconds, and returns how many were removed and how many were deferred because the owner could not confirm removal. A status of `busy` means another collection holds the lock; retry later. Without the key the method does not exist.
  - Pass `{ watermarks: { high, low } }`, each with `bytes` and `inodes`, to collect only when recorded cache usage is above `high` on either figure. Collection then takes the least recently used eligible entries first and stops once both figures are at or below `low`. Below `high` the call returns status `below-watermark` and touches nothing.
  - Pass `{ dryRun: true }` to get the `candidates` collection would remove, in order, without claiming, removing or calling the owner.
  - The node never collects on its own. Automatic deletion is an operator decision: schedule the call yourself.
- On Linux, set the backend option `dependencyRetention: { id }` and pass `backend.dependencyRetention` as the node's `dependencyRetention`. Entries published from then on name their generation by the entry directory's inode, which a move to trash keeps, so a removal interrupted by a restart finds its tree again. The owner removes only that generation; a different tree at the same address, a tampered manifest or another owner's claim is preserved. A generation recorded on another device number (a btrfs or LVM remount can renumber it) is also preserved and reported unknown: collection keeps deferring it rather than dropping the record of a tree still on disk. `backend.dependencyRetention.sweep({ minimumAgeS, dryRun })` reclaims the cache's own trash and staging residue (interrupted removals and failed fills) older than `minimumAgeS`, and preserves anything it did not name, anything owned by another user and the staging tree of a fill still running in this process. While any dependency fetch container is listed, or the listing fails, all staging is preserved, because an orphaned fetch unit may still have it mounted. Call `reclaimOrphanedUnits()` first so the sweep can reach failed-fill staging. A replaced or discarded entry moved to trash can still be mounted by a lease, so while any lease container is listed, or the listing fails, all trash is preserved; sweep trash once the node is idle. An entry the backend cannot name after publishing it (its generation lookup fails) is reported without a publication, so collection never reaches it. A dry run reports the candidates and removes nothing.

- On Linux, set the backend option `dependencyCaps` to bound the dependency cache. `fillBytes` and `fillInodes` bound the tree one fill publishes. `namespaceBytes` and `namespaceInodes` bound all trees published in one client namespace (one per authenticated client and lease kind), counting the tree being published and not the entry it replaces. Bytes are regular-file sizes and inodes are published entries, the same figures a fill reports. A breach fails `prepare` with `quota`, publishes nothing and is not quarantined; the staging tree is removed, and anything an interrupted removal leaves behind is staging residue for the sweep above. The fill caps are checked while the publish walks the fetched tree, so an over-cap tree stops the walk early; they do not stop the fetch unit itself, which stays bounded by `dependencyFetchTimeoutMs`. Namespace usage is read from the published manifests, with publishes into one namespace serialized in the backend process, so give each cache root to one backend. A namespace entry whose manifest cannot be read fails capped fills in that namespace as `unavailable` rather than risk exceeding the cap. Each cap is a positive safe integer; a key left unset is not capped, and without `dependencyCaps` nothing is capped.

Decide `retainS` from your disk budget, not from the longest expected idle gap. Watch free space and inodes, and set the admission `minDiskGiB` and `minInodesPct` thresholds so that the node refuses new work before the disk fills.

## Credential rotation

cell does not issue control credentials. The issuing authority lives outside the node, so rotation is a configuration change plus an issuer-side change.

**Control credentials.** [`controlKeys`](../packages/node/src/control-plane/types.ts) lists the accepted issuer keys, each with an issuer, key ID, algorithm and the clients and nodes it may vouch for. Rotate without downtime in this order:

1. Add the new key to `controlKeys` under a new key ID and restart the node. Both keys verify.
2. Have the issuer start signing with the new key and wait until the old credentials have expired.
3. Remove the old key from `controlKeys` and restart. Credentials signed by it are now refused.

To revoke immediately, for example after a suspected leak, remove the key first and accept that clients are refused until reissued.

**Exec key.** [`execTokenKey`](../packages/node/src/control-plane/types.ts) signs the lease-bound tokens that authorize data-plane calls. Replacing it invalidates every outstanding exec token, so running leases lose data-plane access. Rotate it on a drained node, or when you must stop old grants, as in a serving downgrade. Generate at least 32 random bytes, store them outside the repository and the sandbox, and never log them. Rotating the exec key alone is not enough when a restored lease can still be renewed, because renewal mints a token under the new key. Rotate or revoke the control credentials as well.

Never put a credential in `allowedEnv`, a log line or an error message.

## Reading health

`service.health()` resolves to `{ live, ready }`, plus a `reason` whenever `ready` is false. It is advisory: it does not gate requests. Use it as a readiness check and as the post-upgrade check. It runs these checks in order, and the first one that fails sets the reason. A drain or shutdown that begins while a backend probe is waiting is picked up on the same call.

| `reason`                | `live` | Meaning and action                                                                                                                                                                                                                                            |
| ----------------------- | ------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `closed`                | false  | `service.close()` has begun. Expected during shutdown. A closed service does not reopen; if this is unexpected, read `onDiagnostic` and `onLog` output, then start a new process.                                                                             |
| `state-unavailable`     | true   | The lease database failed its probe: the schema no longer matches, or the writer lock could not be taken for a test write that is always rolled back. Check disk space, permissions and anything else holding the database. Never delete it; see the runbook. |
| `disabled`              | true   | The embedder's `admission.catalogue()` reports `enabled: false`. This is the embedder's switch, not a node fault. Re-enable it there and call `service.control.wake()`.                                                                                       |
| `draining`              | true   | The node is draining, from `initialDraining`, the operator's drain call or the catalogue. Expected during an upgrade. Resume with the operator's drain call; the drain flag is process-local, so a restart returns to `initialDraining`.                      |
| `backend-unavailable`   | true   | No offered flavour and class resolves to a backend that can provision and whose probe reports available. Check the backend (rootless Podman, storage root, pinned image) and `resolveBackend`. See the note on probe timing below.                            |
| `backend-probe-running` | true   | A backend probe did not finish inside the scrape budget. Scrape again; if it persists the backend is slow or hung, so check its management commands.                                                                                                          |

Notes:

- `ready: true` means the lease database passes its probe, the node is enabled and not draining, and at least one offered flavour and class has a backend that probes available. It does not mean every flavour is available, and it says nothing about inventory reconciliation; see [After an unclean restart](#after-an-unclean-restart).
- `backend-unavailable` is also reported when no class is offered (a class whose runtime network is not `none`, or a flavour without a provisionable backend), and when `resolveBackend` or the catalogue throws. The probe error is never surfaced.
- Probe timing is fixed and not a `NodeServiceDependencies` key. The node service passes no probe options, so `probeTtlMs` (60 seconds) and `probeTimeoutMs` (3 seconds) always take their defaults. A settled backend verdict, positive or negative, is reused for the TTL, so after fixing a backend allow up to a minute before `ready` returns. A scrape that finds no probe pending starts a new one once the verdict is stale, so a backend that settles is probed at most once per TTL by a steady readiness check. One scrape waits at most 3 seconds for a probe, so give a readiness check a timeout above that. The probe itself is never cancelled; a probe stuck past five scrape deadlines (15 seconds) is replaced, with at most three in flight per backend. See [A hung backend probe](#a-hung-backend-probe).
- The database write probe is cached for one second.
- Backend identity for probing is object identity: return the same backend object from `resolveBackend` while the mechanism is unchanged. A new object starts without probe state.

### A hung backend probe

A backend probe that never settles holds one of three probe slots for its backend object. The TTL ages settled verdicts only, so it never frees a slot, and nothing else frees one by time. The three slots fill like this, with the default 3-second timeout and a scrape at least every few seconds:

1. The first scrape starts a probe and reports `backend-probe-running` after 3 seconds.
2. 15 seconds after that probe started, the next scrape abandons it and starts a second probe. 15 seconds later it does the same and starts a third.
3. From then on no further probe starts for that backend object, however long the scrapes continue. Every scrape returns `backend-probe-running`, not `backend-unavailable`, because a probe is still pending and there is no verdict. Reaching the full cap takes about 30 seconds of scrapes.

Only offerings that resolve to that backend object are affected. An offering backed by another backend object that probes available still reports `ready: true`.

Response:

1. Treat a `backend-probe-running` that outlasts a few scrapes, or lasts past 30 seconds, as a hung backend, not a slow one. Do not wait for the TTL to expire.
2. Find and clear what the probe is waiting on: the rootless Podman management command, a stuck storage root or a locked state directory. Killing the hung command lets its probe settle.
3. When any of the three probes settles, the backend object is unblocked. If the settled verdict applies to the pending probe, `ready` returns on the next scrape. Otherwise it waits for the pending probe to age out and be replaced, up to 15 seconds, and a negative verdict then holds for the TTL.
4. If the probes cannot be made to settle, restart the embedder process, or return a new backend object from `resolveBackend`: a new object starts with no probe state. Do not delete the lease database to clear it.

## Reading the snapshot

`service.snapshot()` returns the process-local, cumulative observations of a running node. Reading it does not probe a backend and does not reset anything, so you can scrape it as often as you like. It resets only when the process restarts. Pair it with `service.health()` (see [Reading health](#reading-health)), which reports advisory liveness and readiness and does not gate requests.

The snapshot has two parts, and a third when exec timings are on.

- **`counters`**: cumulative integers.
  - `orphanUnits`: startup inventory units that had no active lease after reconciliation. A nonzero value after a restart means the previous run left units behind; check that the backend reclaimed them.
  - `leakedSlots`: distinct pool and slot pairs whose termination or retirement could not be proven. A retry of the same slot counts once. A nonzero value means capacity is held back; investigate before it grows.
  - `syncRejects`: decoded sync requests refused for a reject or quota outcome.
  - `gitInRejects`: decoded `git-in` requests refused for a reject or quota outcome, refused bundles included. A rise with no matching client change suggests a client sending malformed or hostile bundles.
  - `decodeGuardTrips`: requests refused by the header, duplicate-key, body framing or archive decode guards. A sudden rise suggests a misbehaving or hostile client.
- **`phases`**: for each of `stateOpen`, `workspaceRecovery`, `request`, `sweep` and `shutdown`, a `count`, a `totalMs` and a `maxMs`. Divide `totalMs` by `count` for a mean. A large `maxMs` for `stateOpen` or `workspaceRecovery` explains a slow start; a growing `sweep` mean means cleanup retries are piling up.
- **`exec`**: present only when `execTimings` is `local` or `trailer`. It aggregates every exec that reached a lease; a request refused before its exec token named a lease is not counted, and the counters above cover it.
  - `outcomes`: execs that ended with an RC trailer (`exit`), with a node timeout (`timeout`) or with an ERR line (`error`).
  - `wall`: a histogram of each exec's wall time on the node, from receiving the request to composing its final line.
  - `phases`: one histogram for each exec phase, `request`, `admit`, `spawn`, `run`, `collect` and `finish`, as [§4.4](contracts/sandbox-v1.md#44-execution-attachment-and-cancellation) defines them. A phase's histogram counts only the execs that passed through it, so a refused exec adds to `request` and `admit` but not to `run`. The phases of one exec add up to its wall time.
  - `boundsMs`: the upper bucket bounds every histogram shares, a 1-2-5 series from 1 ms to 500 s. Each histogram has a `count`, a `totalMs`, a `maxMs` and `counts`: `counts[i]` holds the durations above `boundsMs[i - 1]` and at most `boundsMs[i]`, and the last entry holds every longer one.

The same records reach `onLog` as `exec` lines carrying `leaseId`, `outcome`, `wallMs` and `phasesMs`. Use them to attribute a slow exec: a large `spawn` points at the backend launch or a container started at first use, a large `collect` at the process stop or a descendant holding the output open, and a large `request` at a slow client or link. The timings are diagnostic only. They never change an outcome, and nothing should treat them as a correctness signal.

Counters only grow within a process, so alert on the rate of change between scrapes, not on an absolute value, and expect them to start from zero after every restart.
