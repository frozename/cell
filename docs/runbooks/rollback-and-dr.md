# Rollback and disaster-recovery drill

## Scope

Use this runbook before the production soak and whenever a migration rollback, corrupt state directory or lease database, or node-host loss makes cell unsafe or unavailable. The embedder owns routing and rollback; cell never falls back to weaker isolation. Any live drill is operator-only and must not run in CI. CI tests only disposable state and loopback transport.

## Preconditions

- Keep the previous execution path deployable and independently configured at every migration stage, including after cutover. Record the last known-good release and routing configuration, who can switch traffic, and which workloads the previous path is approved to run. Keep its state separate from cell state.
- For a live drill, use a disposable node, a dedicated backend storage scope, and a harmless check. Confirm that no production clients, workspaces, or leases share that scope. Agree on the abort conditions and how to fence the node before starting.
- Know which storage belongs to the affected node: the lease database and its SQLite sidecars, backend storage, workspace slots, and dependency cache. Keep an independent source of trusted configuration and the backend's operator inventory procedure.

## Detection

- **Corrupt state:** SQLite rejects the lease DB as corrupt or not a database, or validation shows that the state directory cannot be trusted. Do not publish either transport if `createNodeService` rejects. The corruption test uses Bun's typed `SQLiteError` (`SQLITE_NOTADB`); `LeaseStoreError` covers schema-version problems, not corrupt database bytes. An unsupported schema version alone is a deployment mismatch, not evidence of corruption.
- **Node-host loss:** Control and data endpoints are unreachable or stop returning valid replies. An unsuccessful connection to the control endpoint produces `llamactl sandbox: DEFER transport` and exit `75`; SSH establishment failure can produce `DEFER ssh`. Use the [SDK exit interpretation](../contracts/sandbox-v1.md#5-client-cli-exit-and-stderr-contract), not a transport exit status, to decide whether an authoritative check result exists. A transport loss after submission does not prove that the command never ran.

## Procedure

1. **Fence and fall back.** Remove the affected node from placement and block new cell acquisitions for the affected traffic. Route eligible new requests to the previous path as described under Rollback. Drain a healthy cell instance if safe; on a corrupt or unreachable node, fence both transports without depending on its lease DB or drain handler. Stop the service, sweepers, and other state writers where reachable. If the host is lost, keep it fenced when it returns.
2. **Exercise both failures on disposable state.** With the drill service stopped, corrupt a disposable copy of the lease database and attempt startup with that copy. Check that no handlers become available. Separately, make the drill node unreachable before acquire and run the harmless check through the SDK; record the DEFER marker, exit status, and runner decision. Do not inject faults into production storage or endpoints.
3. **Quarantine corrupt state.** With writers stopped, move the affected state out of service into restricted quarantine. Copy the whole state directory byte for byte, with the lease database and any WAL, SHM, or journal sidecars together, before any start attempt: a failed start can checkpoint into the main file and truncate the WAL (#201), so never use the original as the test subject. Record the incident, affected scope, and diagnostic codes. Do not repair in place, discard sidecars, or point a serving process at a newly empty DB while old backend resources may survive. If inventory requires the original backend storage, preserve it for isolated inspection without returning the node to service.
4. **Reconcile from backend inventory before rebuilding.** The intended inventory API is `listLiveLeaseIds` (#82). It is not exposed by `IsolationBackend` in `@cell/executor` or by the backends in `@cell/backends` in this checkout. The embedder's `NodeServiceDependencies.liveLeaseIds` callback is the only inventory hook today: the embedder supplies the live unit IDs and the node reconciles the rows of an intact database against them. Cell does not discover backend units for the embedder and cannot reconstruct missing grants from those IDs. Until supported inventory and rebuild automation exist, use an authoritative, operator-verified inventory of the original backend scope. Never substitute an empty set for a failed listing or treat host loss as proof of an empty inventory. If that scope cannot be inventoried or safely fenced, keep it offline and escalate.
5. **Rebuild cleanly after accounting for the inventory.** Stop and account for every old unit and its residual resources, or keep the entire old scope fenced and verify that its resources and capacity cannot be reused by the replacement. IDs alone cannot reconstruct authorization, expiry, replay history, or workspace ownership. Do not recreate active grants or attach old workspace trees to the new service. Provision fresh state and storage from trusted configuration, use a fresh per-node exec key, and issue new leases only. Re-create corrupt client configuration from trusted enrollment sources, not from backend IDs. Keep uncertain resources quarantined, not eligible for GC or reuse.
6. **Test before restoring traffic.** Start the replacement without routing production work. Complete Verification and obtain operator sign-off before restoring cell for a small cohort. Keep the previous path ready throughout the soak.

## Verification

- A lease database that is present but not a valid database prevents startup and neither transport admits work. Quarantined state remains out of service, and no corrupt data is silently replaced or trusted. See Known gaps for the cases this does not cover.
- The unreachable check returns exit `75`, is interpreted as DEFER, and is not recorded as a failed check. A real completed check result or verified timeout is final and does not trigger fallback.
- Inventory and cleanup evidence account for old units and held capacity; no old token or workspace is accepted on the replacement. A new lease can acquire, sync, execute, and release through the configured isolation backend.
- The previous path runs an approved check independently of cell. Record the route change, elapsed recovery time, results, and any remaining blockers before signing off the drill for the soak.

## Known gaps

These are not detected or prevented by cell today, so the procedure covers them by fencing and operator checks until they are closed.

- A zero-length or freshly created empty lease database starts as a new store and accepts work (#200). After a truncation, replacement or loss of the lease database, keep the node fenced until an operator has verified the state directory and the backend inventory; a node that starts is not evidence that state is intact.
- A failed start against a damaged database can modify it and truncate its WAL (#201). Work on a copy, as in step 3.

## Rollback

At any migration stage, switch the embedder's routing for new work back to the pinned previous execution path. If the runner still invokes the SDK, use its `disabled` override or the `remote-heavy.disabled` entry in a trusted client state directory to produce `DEFER disabled` (exit `75`). If cell state itself is suspect, bypass cell at the routing boundary instead of depending on that state. Keep the previous path's authorization, isolation, and capacity gates in force; defer if it cannot safely run the workload.

Let already-running work on a healthy node finish if safe, or cancel and confirm cleanup. Do not replay a final result, apply unverified write-back, or automatically retry work that may have started unless its outcome is resolved or the workload is explicitly safe to repeat. If recovery or the canary fails, fence cell again and stay on the previous path. Never restore the quarantined state to service as a rollback shortcut.

## Escalation

Escalate to the embedder and backend operators if fencing, inventory completeness, cleanup, isolation, or safe fallback cannot be verified. Keep the affected node out of placement and keep the soak blocked until the drill passes. Preserve diagnostic evidence in restricted storage; record only redacted findings in shared reports. Track missing backend inventory under #82 and do not report inventory-driven recovery as automated or verified until it has been exercised.
