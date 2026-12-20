# cell: operator guide

This guide is for the person who runs a cell node: installing it, configuring it, upgrading it, rolling it back, keeping disk use bounded, rotating credentials and reading the node's snapshot. It is generic. It names no host, fleet or deployment. Read [product.md](product.md) for what cell is, [architecture.md](architecture.md) for the layers and [embedding.md](embedding.md) for the wiring of an embedder.

cell has no standalone daemon and no configuration file. A node is a library, `@cell/node`, composed by an embedder process. The embedder owns the transports, the credential issuing authority and any fleet placement. The operator's configuration is therefore the `NodeServiceDependencies` object the embedder passes to `createNodeService`. This guide documents that object key by key. It does not define a separate schema.

## Install

1. Install the pinned Bun release named by `packageManager` in `package.json`. cell runs only under Bun; there is no Node, npm, yarn or pnpm path.
2. Check out the release you intend to run and run `bun install`. Every dependency is pinned exactly, and the packages export raw TypeScript, so there is no build step and no `dist/` directory to deploy.
3. On Linux, provide rootless Podman and build or pull the pinned sandbox image from [`images/Containerfile`](../images/Containerfile). Reference the image by digest in the backend's image allowlist. The macOS backends report themselves unavailable, so a macOS host cannot run work yet.
4. Provision, outside cell and before the first start: an absolute state directory for the lease database, the control credential verification keys, the per-node exec key (at least 32 bytes) and the list of environment names a sandbox may receive.
5. In the embedder, await `createNodeService(deps)` once per node database. It resolves after startup recovery. If it rejects, publish neither transport. Schedule `service.control.sweep()` and call `service.control.wake()` as described in [embedding.md](embedding.md).

Run no heavy job to verify an install. Reading the `health()` result and the snapshot (see [Reading the snapshot](#reading-the-snapshot)) is enough to confirm the node came up.

## Configuration keys

`NodeServiceDependencies` is declared in [`node-service/types.ts`](../packages/node/src/node-service/types.ts). It combines three sources: keys declared there, the control-plane keys it inherits from `ControlPlaneDependencies` (minus `units`, which the node supplies itself) and five data-plane limits it picks from `DataPlaneDependencies`. The `admission` key is a nested object with its own keys, listed last. Each key below links to the source file that declares it. A key not listed here is not configuration.

### Node identity and state

| Key                                                              | Meaning                                                                                                                     |
| ---------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| [`node`](../packages/node/src/control-plane/types.ts)            | The node name bound into credentials and exec tokens. Control credentials are valid only for nodes they list.               |
| [`databasePath`](../packages/node/src/control-plane/types.ts)    | The lease database file. Keep it, with its `-wal`, `-shm` and journal sidecars, in restricted storage with its own backups. |
| [`epochSeconds`](../packages/node/src/control-plane/types.ts)    | Optional clock override in epoch seconds. Leave it unset outside tests.                                                     |
| [`sshEndpoint`](../packages/node/src/control-plane/types.ts)     | Returns the data-plane endpoint a client is told to connect to for a flavour.                                               |
| [`hostReport`](../packages/node/src/control-plane/types.ts)      | Reports the host's OS, architecture, CPU count, host identity and guard values in the offer.                                |
| [`initialDraining`](../packages/node/src/control-plane/types.ts) | Start the node draining. A draining node refuses new acquires. Use it for a controlled start during an upgrade.             |
| [`onLog`](../packages/node/src/control-plane/types.ts)           | Optional sink for schema-validated JSON log lines. Delivery is asynchronous and not awaited.                                |
| [`onDiagnostic`](../packages/node/src/control-plane/types.ts)    | Optional sink for node diagnostics such as a failed acquire rollback. Alert on it.                                          |
| [`onWorkspaceAdopt`](../packages/node/src/node-service/types.ts) | Optional node-internal telemetry for workspace reuse. It is not a lease event and not part of the wire protocol.            |

### Authentication and grants

| Key                                                                 | Meaning                                                                                                                     |
| ------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| [`controlKeys`](../packages/node/src/control-plane/types.ts)        | Trusted issuer public keys: issuer, key ID, algorithm and the clients and nodes each key may vouch for. See rotation below. |
| [`verifier`](../packages/node/src/control-plane/types.ts)           | Verifies a credential's signature with the configured key and returns only the signed claims bytes.                         |
| [`decodeCredential`](../packages/node/src/control-plane/types.ts)   | Splits a bearer credential into its claims bytes and key ID without trusting it.                                            |
| [`isOperator`](../packages/node/src/control-plane/types.ts)         | Decides whether a bearer is the operator, which alone may drain. Keep it separate from client credentials.                  |
| [`execTokenKey`](../packages/node/src/control-plane/types.ts)       | The per-node secret that signs and verifies lease-bound exec tokens. At least 32 bytes. See rotation below.                 |
| [`execVerbs`](../packages/node/src/control-plane/types.ts)          | Selects the data-plane verbs granted for a kind, class and client. Clients never pick their own verbs.                      |
| [`hasMaintenanceGrant`](../packages/node/src/node-service/types.ts) | Decides whether a client holds the separate maintenance grant that `gc` requires, checked on each call.                     |
| [`allowedEnv`](../packages/node/src/node-service/types.ts)          | The environment names a sandbox may receive. The node re-checks the list; no credential belongs in it.                      |

### Runtime, backends and recovery

| Key                                                                   | Meaning                                                                                                                                      |
| --------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| [`resolveBackend`](../packages/node/src/node-service/types.ts)        | Returns the isolation backend that owns a flavour and class, including for recovery and GC of older grants. Return one object per mechanism. |
| [`describeDataPlane`](../packages/node/src/node-service/types.ts)     | Supplies the sandbox root, verified toolchains and implemented verbs for a flavour and class.                                                |
| [`runtimeOptions`](../packages/node/src/node-service/types.ts)        | Optional per-lease backend options: the image and the remaining workspace storage.                                                           |
| [`liveLeaseIds`](../packages/node/src/node-service/types.ts)          | Optional authoritative inventory override. Never return an empty set to hide a failed listing.                                               |
| [`inventoryTimeoutMs`](../packages/node/src/node-service/types.ts)    | Per-backend bound for live-unit discovery. The default is 35 seconds; do not lower it below the backend's management timeout.                |
| [`unconfirmedGraceS`](../packages/node/src/control-plane/types.ts)    | Age after which an unbound grant is released and create-inventory doubt ends. The default is 60 seconds.                                     |
| [`workspaceReuse`](../packages/node/src/node-service/types.ts)        | Cross-lease workspace reuse: `off` (default), `revalidate-only` or `on`.                                                                     |
| [`workspaceReuseStorage`](../packages/node/src/node-service/types.ts) | Storage isolation gate for reuse. Absent means report mode, where reuse is allowed.                                                          |

### Retention

| Key                                                                 | Meaning                                                                                                                |
| ------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| [`workspaceRetention`](../packages/node/src/node-service/types.ts)  | `retainS` and `minRetainS` in seconds, with `minRetainS` no greater than `retainS`. See [GC retention](#gc-retention). |
| [`dependencyRetention`](../packages/node/src/node-service/types.ts) | Opt-in owner that removes claimed dependency-cache generations. Enable it only for an isolated cache.                  |

### Transport limits and streams

| Key                                                                    | Meaning                                                                                                            |
| ---------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| [`bodyBudgetBytes`](../packages/node/src/data-plane/types.ts)          | Node-wide limit on reserved sync-apply bytes. The default is 1 GiB.                                                |
| [`bodyBudgetPerClientBytes`](../packages/node/src/data-plane/types.ts) | Reserved sync bytes one client may hold. By default the larger of half the budget and the largest single transfer. |
| [`bodyMinBytesPerSecond`](../packages/node/src/data-plane/types.ts)    | Minimum sustained sync-apply body rate once the grace ends. The default is 1 MiB/s.                                |
| [`bodyRateGraceMs`](../packages/node/src/data-plane/types.ts)          | Grace before the rate floor applies. The default is 5 seconds.                                                     |
| [`readDeadlineMs`](../packages/node/src/data-plane/types.ts)           | Time allowed separately for a request header and for body framing. The default is 60 seconds.                      |
| [`eventPageSize`](../packages/node/src/control-plane/types.ts)         | Events returned per page of a `sandbox.events` stream.                                                             |
| [`pollMs`](../packages/node/src/control-plane/types.ts)                | Polling interval for event streams and the admission scheduler.                                                    |
| [`maxStreamS`](../packages/node/src/control-plane/types.ts)            | Optional maximum lifetime of one event stream, in seconds.                                                         |
| [`maxStreamsPerClient`](../packages/node/src/control-plane/types.ts)   | Concurrent event streams per client before `TOO_MANY_REQUESTS`. The default is 8.                                  |

### Admission keys

`admission` is the nested object on `NodeServiceDependencies`. The node supplies `databasePath`, `epochSeconds`, `snapshot` and `activeLeaseCount` itself, so they are not configurable here. Provide measured gate inputs, not a verdict: the node owns the thresholds and the acquire queue.

| Key                                                                                 | Meaning                                                                                                   |
| ----------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| [`admission`](../packages/node/src/control-plane/types.ts)                          | Groups the node's admission settings, detailed in the rows below.                                         |
| [`admission.catalogue`](../packages/node/src/admission.ts)                          | The offered kinds, classes and flavours. The node narrows it to what a backend can provision.             |
| [`admission.gateInputs`](../packages/node/src/admission.ts)                         | Returns fresh load, host memory, swap and guard measurements on every admission evaluation.               |
| [`admission.thresholds`](../packages/node/src/admission.ts)                         | Node-owned limits: host memory reserve, load, swap and the optional disk, inode, power and thermal gates. |
| [`admission.scheduler`](../packages/node/src/admission.ts)                          | Optional wait and wake clock for the queue. The default polls every 250 milliseconds.                     |
| [`admission.priorityCap`](../packages/node/src/admission.ts)                        | The highest priority a client may use. The v1 default is zero.                                            |
| [`admission.activeLeaseLimit`](../packages/node/src/admission.ts)                   | Maximum active leases per client.                                                                         |
| [`admission.hostFacts`](../packages/node/src/admission.ts)                          | Host facts for the configured disk, inode, power and thermal gates. Required when one is set.             |
| [`admission.onMeasurementError`](../packages/node/src/admission.ts)                 | Called when a gate measurement fails. Alert on it.                                                        |
| [`admission.maxPending`](../packages/node/src/admission.ts)                         | Most acquires queued at once across all clients. The default is 1024.                                     |
| [`admission.maxPendingPerClient`](../packages/node/src/admission.ts)                | Most acquires one client may have queued at once. The default is 64.                                      |
| [`admission.pool`](../packages/node/src/admission-service.ts)                       | The pool name that leases are accounted against.                                                          |
| [`admission.selectSlot`](../packages/node/src/admission-service.ts)                 | Chooses the slot for a granted class and flavour.                                                         |
| [`admission.poolTotals`](../packages/node/src/control-plane/types.ts)               | The pool's total slots, memory and CPU quota.                                                             |
| [`admission.unmeasuredCommitmentsGiB`](../packages/node/src/control-plane/types.ts) | Optional host memory committed outside the gate measurements.                                             |

A request that would have to wait is refused at once with `ConcurrencyCap` when a queue bound is full, whatever check failed first. The per-client bound is checked before the node-wide bound, and the `detail` is `ClientAcquireQueueFull` or `AcquireQueueFull`. Clients must not depend on the detail strings. Requests granted or refused without waiting do not count against either bound. Both keys must be non-negative integers, and a bound of zero refuses every request that would have to wait. See [§3.4](contracts/sandbox-v1.md#34-refusal-reasons).

## Upgrade

1. Drain: start no new work on the old build. Have the operator drain the node (or restart it with `initialDraining`) and let running leases finish or expire. Check `health()` and the snapshot.
2. Stop every writer: the service, the sweeper and any backup job.
3. Take an offline, byte-for-byte copy of the whole state directory, including the lease database with its `-wal`, `-shm` and journal sidecars. Verify the copy and record which build it belongs to. The new build migrates the lease database in place on its first start, and the migration is forward-only, so this copy is the only schema-downgrade path.
4. Check out the new release and run `bun install`. Compare the new `NodeServiceDependencies` against your configuration: a new required key fails typecheck in the embedder.
5. Start the node with its previous routing still disabled. Confirm startup recovery finished, `health()` reports `ready`, and the snapshot counters and phase timings are sane. Then enable traffic for a small cohort before the rest.

## Rollback

Switch the embedder's routing for new work back to the previous execution path first; cell never falls back to weaker isolation. Rolling back the binary is a different matter because the lease schema is forward-only. An older build refuses a migrated database with `schema-newer-than-build`, and `createNodeService` rejects, so neither transport starts.

Do not delete the database to get past that refusal, and do not copy the pre-upgrade copy over current state: it is stale and can resurrect ended leases or free slots that were retired afterwards. Keep routing on the previous path, preserve the migrated state, and follow [rollback-and-dr.md](runbooks/rollback-and-dr.md) for a clean rebuild or, if sign-off makes it unavoidable, a serving downgrade. A serving downgrade requires invalidating every grant the restored image could revive, which means rotating the exec key and the control credentials as in the next sections.

## GC retention

Garbage collection never deletes a workspace held by an active lease. Two keys control what else it removes.

- [`workspaceRetention`](../packages/node/src/node-service/types.ts) sets `retainS`, the seconds an unleased workspace is kept after its lease ended, and `minRetainS`, the shorter floor for pressure-driven collection. `minRetainS` may not exceed `retainS`; the node rejects an invalid policy. The `gc` verb applies `retainS`: a client with the maintenance grant can trigger it for its own eligible workspaces. Pressure-driven collection with `minRetainS` is node-internal, and the node service does not schedule it, so the embedder cannot rely on it to free disk. Retained workspaces are what makes reuse fast, so a larger `retainS` trades disk for speed.
- [`dependencyRetention`](../packages/node/src/node-service/types.ts), when set, makes `service.collectDependencies(minimumAgeS)` available. The call asks the owner to remove dependency-cache generations older than `minimumAgeS` seconds, and returns how many were removed and how many were deferred because the owner could not confirm removal. A status of `busy` means another collection holds the lock; retry later. Without the key the method does not exist.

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

## Reading the snapshot

`service.snapshot()` returns the process-local, cumulative observations of a running node. Reading it does not probe a backend and does not reset anything, so you can scrape it as often as you like. It resets only when the process restarts. Pair it with `service.health()`, which reports advisory liveness and readiness and does not gate requests.

The snapshot has two parts.

- **`counters`**: cumulative integers.
  - `orphanUnits`: startup inventory units that had no active lease after reconciliation. A nonzero value after a restart means the previous run left units behind; check that the backend reclaimed them.
  - `leakedSlots`: distinct pool and slot pairs whose termination or retirement could not be proven. A retry of the same slot counts once. A nonzero value means capacity is held back; investigate before it grows.
  - `syncRejects`: decoded sync requests refused for a reject or quota outcome.
  - `decodeGuardTrips`: requests refused by the header, duplicate-key, body framing or archive decode guards. A sudden rise suggests a misbehaving or hostile client.
- **`phases`**: for each of `stateOpen`, `workspaceRecovery`, `request`, `sweep` and `shutdown`, a `count`, a `totalMs` and a `maxMs`. Divide `totalMs` by `count` for a mean. A large `maxMs` for `stateOpen` or `workspaceRecovery` explains a slow start; a growing `sweep` mean means cleanup retries are piling up.

Counters only grow within a process, so alert on the rate of change between scrapes, not on an absolute value, and expect them to start from zero after every restart.
