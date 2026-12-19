# Rollback and disaster-recovery drill

## Scope

Use this runbook before the production soak and whenever a migration rollback, corrupt state directory or lease database, or node-host loss makes cell unsafe or unavailable. The embedder owns routing and rollback; cell never falls back to weaker isolation. Any live drill is operator-only and must not run in CI. CI tests only disposable state and loopback transport.

The runbook has two procedures that must never be mixed up:

- **Drill procedure** (disposable state only): deliberately injects faults. Never run it against production state, endpoints, or a node that holds real leases.
- **Incident procedure** (real state only): preserves evidence and never injects faults.

## Preconditions

- Keep the previous execution path deployable and independently configured at every migration stage, including after cutover. Record the last known-good release and routing configuration, who can switch traffic, and which workloads the previous path is approved to run. Keep its state separate from cell state.
- Before every upgrade, and before the first start of any new build, take an offline copy of the whole state directory with all writers stopped: the lease database together with its `-wal`, `-shm` and journal sidecars, byte for byte. A new build migrates the lease database in place on its first start (`migrate()` in `packages/node/src/lease-schema.ts` runs when the store opens), and the migration is forward-only, so this copy is the only schema-downgrade path. Verify the copy, record which build it belongs to, and keep it in restricted storage until the soak ends.
- For a live drill, use a disposable node, a dedicated backend storage scope, and a harmless check. Confirm that no production clients, workspaces, or leases share that scope. Agree on the abort conditions and how to fence the node before starting.
- Know which storage belongs to the affected node: the lease database and its SQLite sidecars, backend storage, workspace slots, and dependency cache. Keep an independent source of trusted configuration and the backend's operator inventory procedure.

## Detection

- **Corrupt state:** SQLite rejects the lease DB as corrupt or not a database, or validation shows that the state directory cannot be trusted. Do not publish either transport if `createNodeService` rejects. The corruption test uses Bun's typed `SQLiteError` (`SQLITE_NOTADB`); `LeaseStoreError` covers schema-version problems, not corrupt database bytes. An unsupported schema version alone is a deployment mismatch, not evidence of corruption.
- **A successful start is not proof of integrity.** Startup reads the schema version, migrates, enables WAL and reconciles rows; it never runs `PRAGMA integrity_check`. A database with a valid header but damaged pages, or a truncated or freshly created empty one (#200), can start. Use the integrity check in the incident procedure on a copy, and the backend inventory, before trusting any state.
- **Node-host loss:** Control and data endpoints are unreachable or stop returning valid replies. An unsuccessful connection to the control endpoint produces `llamactl sandbox: DEFER transport` and exit `75`; SSH establishment failure can produce `DEFER ssh`. Use the [SDK exit interpretation](../contracts/sandbox-v1.md#5-client-cli-exit-and-stderr-contract), not a transport exit status, to decide whether an authoritative check result exists. A transport loss after submission does not prove that the command never ran.

## Drill procedure (disposable state only)

**Never run these steps on production.** They corrupt state and sever endpoints on purpose. Run them only on a disposable node and a disposable copy of the state, as set out in Preconditions.

1. **Fence the drill node.** Remove it from placement and block new cell acquisitions for the drill traffic. Stop the drill service, sweepers, and any other writers.
2. **Corrupt a disposable lease database.** With the drill service stopped, corrupt a disposable copy of the lease database and attempt startup with that copy. Check that `createNodeService` rejects and that no handlers become available on either transport.
3. **Lose the node.** Separately, make the drill node unreachable before acquire and run the harmless check through the SDK. Record the DEFER marker, exit status, and runner decision.
4. **Exercise the pre-upgrade copy.** On disposable state, take the pre-upgrade copy described in Preconditions, start the new build against the original so it migrates, then confirm that the previous build refuses the migrated database with `schema-newer-than-build` and that restoring the copy lets the previous build start. Reconcile the restored copy against the drill backend inventory as in the incident procedure.
5. **Run the incident procedure's recovery steps on the drill state** (copy and verify, integrity check, reconcile, rebuild) to time them and find gaps, then complete Verification.

## Incident procedure (real state only)

Use these steps on a real affected node. They never corrupt anything and never start a serving process against the original files.

1. **Fence and fall back.** Remove the affected node from placement and block new cell acquisitions for the affected traffic. Route eligible new requests to the previous path as described under Rollback. Drain a healthy cell instance if safe; on a corrupt or unreachable node, fence both transports without depending on its lease DB or drain handler. Stop the service, sweepers, and other state writers where reachable. Disable the supervisor's auto-restart for the service, so a restart loop cannot start against the state, then verify that nothing holds the state path: no service, sweeper, backup job, or shell has the database or its sidecars open. If the host is lost, keep it fenced when it returns.
2. **Copy, verify, then quarantine.** With writers stopped and nothing holding the state path, copy the whole state directory byte for byte, with the lease database and any WAL, SHM, or journal sidecars together, before any start attempt: a failed start can checkpoint into the main file and truncate the WAL (#201), so never use the original as the test subject. Verify the copy (every file present, sizes and checksums equal to the original) and only then move the original state out of service into restricted quarantine, untouched and never opened. Record the incident, affected scope, and diagnostic codes. Do not repair in place, discard sidecars, or point a serving process at a newly empty DB while old backend resources may survive. If inventory requires the original backend storage, preserve it for isolated inspection without returning the node to service.
3. **Check the copy's integrity.** On the quarantined copy only, never on the original, open the lease database read-only with the SQLite shell and run `PRAGMA integrity_check`, keeping the copy's sidecars beside it. Opening a WAL-mode database can write to its sidecars, which is why the original stays unopened. A result other than `ok`, or an error such as "file is not a database", means the state cannot be trusted. A result of `ok` shows that the page structure is consistent; it does not show that the rows are complete, current, or match the backend, and it is not sign-off to serve from that state. Tests cover only a non-database file (`SQLITE_NOTADB`), not header-valid page damage, so the integrity result is operator evidence that cell does not produce.
4. **Reconcile from backend inventory before rebuilding.** The intended inventory API is `listLiveLeaseIds` (#82). It is not exposed by `IsolationBackend` in `@cell/executor` or by the backends in `@cell/backends` in this checkout. The embedder's `NodeServiceDependencies.liveLeaseIds` callback is the only inventory hook today: the embedder supplies the live unit IDs and the node reconciles the rows of an intact database against them. Cell does not discover backend units for the embedder and cannot reconstruct missing grants from those IDs. Until supported inventory and rebuild automation exist, use an authoritative, operator-verified inventory of the original backend scope. Never substitute an empty set for a failed listing or treat host loss as proof of an empty inventory. If that scope cannot be inventoried or safely fenced, keep it offline and escalate.

   What `restart()` reclaims, and what it does not. When a database opens, `LeaseStore.restart()` (in `packages/node/src/lease-store.ts`, called from `createNodeService`) clears `busy` markers on active leases and expires leases whose time is due. It ends active rows whose unit is absent from the inventory (as expired, reason `unit_missing`) only when `liveLeaseIds` is supplied. Without a lister, those rows are not ended, and `createNodeService` keeps every unconfirmed slot reserved (`unconfirmedUnitIds`): capacity stays held until an operator accounts for the units. With a lister, only the rows it lists as live stay unconfirmed. `restart()` changes database rows only. It does not discover or remove backend units, workspace trees, or other residual resources, and it cannot recover rows that a damaged database lost.

5. **Rebuild cleanly after accounting for the inventory.** Stop and account for every old unit and its residual resources, or keep the entire old scope fenced and verify that its resources and capacity cannot be reused by the replacement. IDs alone cannot reconstruct authorization, expiry, replay history, or workspace ownership. Do not recreate active grants or attach old workspace trees to the new service. Provision fresh state and storage from trusted configuration, use a fresh per-node exec key, and issue new leases only. Re-create corrupt client configuration from trusted enrollment sources, not from backend IDs. Keep uncertain resources quarantined, not eligible for GC or reuse.
6. **Test before restoring traffic.** Start the replacement without routing production work. Complete Verification and obtain operator sign-off before restoring cell for a small cohort. Keep the previous path ready throughout the soak.

## Verification

### Drill

- A lease database that is present but not a valid database prevents startup and neither transport admits work. The automated test (`packages/node/test/node-service-corrupt-db.test.ts`) covers only a non-database file (`SQLITE_NOTADB`): `createNodeService` rejects with a typed `SQLiteError`, no inventory is read, the main file's bytes are unchanged, and the directory listing is unchanged (no WAL or SHM file is created). It does not cover a database with WAL sidecars or a header-valid database with damaged pages; verify those in the drill and see Known gaps.
- The unreachable check returns exit `75`, is interpreted as DEFER, and is not recorded as a failed check. A real completed check result or verified timeout is final and does not trigger fallback.
- The previous build refuses a migrated database and the restored pre-upgrade copy starts it again.

### Incident

- Quarantined state remains out of service, and no corrupt data is silently replaced or trusted. The copy's integrity check was run and recorded; a successful start of any build is not treated as evidence of integrity.
- Inventory and cleanup evidence account for old units and held capacity; no old token or workspace is accepted on the replacement. A new lease can acquire, sync, execute, and release through the configured isolation backend.
- The previous path runs an approved check independently of cell. Record the route change, elapsed recovery time, results, and any remaining blockers before signing off for the soak.

## Known gaps

These are not detected or prevented by cell today, so the procedures cover them by fencing and operator checks until they are closed.

- A zero-length or freshly created empty lease database starts as a new store and accepts work (#200). After a truncation, replacement or loss of the lease database, keep the node fenced until an operator has verified the state directory and the backend inventory; a node that starts is not evidence that state is intact.
- A failed start against a damaged database can modify it and truncate its WAL (#201). Work on a copy, as in the incident procedure.
- Cell runs no integrity check of its own, and no test covers WAL-bearing or header-valid page damage.

## Rollback

At any migration stage, switch the embedder's routing for new work back to the pinned previous execution path. If the runner still invokes the SDK, produce `DEFER disabled` (exit `75`) in one of two ways. The embedder owns both; neither is an operator flag of cell.

- The `disabled` field of `RunClientDependencies` is a dependency the embedder supplies when it wires the client. The SDK's `createClientDependencies` sets it to `false`, so the embedder must override it (or return `"disabled"` from `deferPolicy`).
- A file named `remote-heavy.disabled` in the client's trusted state directory: the client's `readLocal` checks for that entry before reading client state or source and reports the client as disabled. An empty file is enough.

The SDK never reads environment variables, so do not rely on an environment variable to disable the client.

If cell state itself is suspect, bypass cell at the routing boundary instead of depending on that state. Keep the previous path's authorization, isolation, and capacity gates in force; defer if it cannot safely run the workload.

**Binary rollback after a migration fails closed.** The lease schema migration is forward-only: it bumps the database's `user_version` and has no downgrade. An older build that opens a migrated database refuses it with `LeaseStoreError` code `schema-newer-than-build`, and `createNodeService` rejects, so neither transport starts. Recover either by restoring the pre-upgrade copy of the state directory from Preconditions, reconciled against the backend inventory as in incident step 4 (the copy predates leases issued and ended since it was taken), or by keeping routing on the previous path and leaving cell stopped. Never delete the database to get past the refusal: an empty store starts silently and accepts work (#200).

Let already-running work on a healthy node finish if safe, or cancel and confirm cleanup. Do not replay a final result, apply unverified write-back, or automatically retry work that may have started unless its outcome is resolved or the workload is explicitly safe to repeat. If recovery or the canary fails, fence cell again and stay on the previous path. Never restore the quarantined state to service as a rollback shortcut.

## Escalation

Escalate to the embedder and backend operators if fencing, inventory completeness, cleanup, isolation, or safe fallback cannot be verified. Keep the affected node out of placement and keep the soak blocked until the drill passes. Preserve diagnostic evidence in restricted storage; record only redacted findings in shared reports. Track missing backend inventory under #82 and do not report inventory-driven recovery as automated or verified until it has been exercised.
