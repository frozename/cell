# Linux rootless Podman backend: workspace and publish path audit

Static code review of the workspace sync, publish and slot code. Nothing was executed, measured or fuzzed, and no source file was changed. Statements below describe what the code does when read, not behaviour observed at runtime.

## Revisions

- **Original review:** `61f0cd4bdff7907e6fdeef8918c4b311a21cba8b`.
- **Checked against:** `09f8adfef883f4bdfa4aba95e4197f395dc48c30`. Every location below was re-read from that revision with `git show`. The pin applies to this document only; changes after it were not reviewed.
- **Earlier check:** `8e3e3f266db61cbd0953ffd491a5459e999daf43`, the revision the previous version of this document cited.

Locations below are repository-relative and refer to the checked revision. Between the original and the checked revision the cited files under `packages/executor/src/workspace/` changed only in `sync.ts` (a side-effect-free plan check, so line numbers shifted), `packages/contract/src/schemas/data-plane.ts` only in the exec token length bound, and `packages/backends/src/linux/` in `dependency-cache.ts` and `validation.ts` among others. The node data plane (`packages/node/src/data-plane/`) changed in how sync bodies are admitted; that affects F1 and F2. The remaining cited files were unchanged.

Between the earlier check and the checked revision, the cited code changed only in the node data plane, and the contract changed in wording:

- **#192** (readiness, structured lease logs, incident counters) changed `dispatch.ts` and `arguments.ts`. It adds rejection observation around the body reservation and maps an archive quota failure to a distinct internal code that is returned to the client as `quota`. The reservation, precheck and body read order is unchanged, so F1 and F2 are unaffected apart from line numbers. The F1 citations moved.
- **#211** (bounded queued acquires, client eligibility) changed admission code outside the audited paths and added two lines to `docs/contracts/sandbox-v1.md` before the cited passages. The F12 and F13 contract citations moved by two lines. No finding changed.

## Scope

Read in full or in the cited ranges:

- `packages/backends/src/linux/`: `workspace-slots.ts`, `workspace-helper.ts`, `workspace-protocol.ts`, `workspace-input.ts`, `workspace-fs.ts` (partial), `workspace-removal.ts` (partial), `workspace-applier.ts` (publish path), `dependency-helper.ts`, `dependency-helper-process.ts`, `dependency-cache.ts` (partial), `helper-entry.ts`, `helper-launcher.ts`, `helper-protocol.ts`, `helper-wiring.ts`
- `packages/executor/src/workspace/`: `tar-reader.ts`, `tar-fields.ts`, `tar-stream.ts`, `transfer-limits.ts`, `sync-input.ts` (partial), `sync.ts` (partial)
- `packages/node/src/data-plane/`: `dispatch.ts`, `body-budget.ts`, `arguments.ts` (sync-apply path, recheck only)
- `packages/contract/src/schemas/data-plane.ts` (path and manifest schemas)

Searched for filesystem calls only: `workspace-inspect.ts`, `workspace-revalidate.ts`, `workspace-source.ts`, `dependency-inputs.ts`, `probe.ts`.

## Summary

1. **Workspace sync containment.** No path was found by which an archive writes outside the workspace. Containment rests on three layers: the tar reader accepts only regular files, directories and symlinks; the executor compares every entry with the plan; the helper publishes through descriptor-relative calls that do not follow symlinks. The open items are resource bounds (F1, F2), name and path length limits (F3), non-atomic publish (F4) and name-collision handling (F5).
2. **Workspace slots.** Slot reuse requires the previous workspace directory to be absent and the staging directory is cleared on each new binding. No path from one lease's files to the next was found in the code read. Open items: single-writer assumption for the binding record (F6) and quota checked at probe time only (F7).
3. **Helper protocol.** The workspace helper uses length-prefixed frames with caps and fails closed on truncation. The dependency helper has unbounded stdin and a host-side parse that is not guarded (F9, F10).
4. **Descriptor-relative access.** The sync publish path is descriptor-relative. The host-side slot bookkeeping is not (F8).

## Dispositions

Severity is the reviewer's static rating. "Provisional" means it was not confirmed by measurement.

### F1: archive reader allocates per member before data is available

- **Location:** `packages/executor/src/workspace/tar-stream.ts:53`; `tar-reader.ts:105-116`.
- **Severity:** MED (provisional). **Disposition:** open, context updated.
- **Finding:** `TarStream.take` allocates a buffer sized from the member header before the bytes are read. The only bound on that size is the cumulative payload cap (`transfer-limits.ts`), not the declared body length.
- **Context at the checked revision:** the original text said the reader runs with no earlier admission. That is stale. The node now prechecks the plan before buffering (`dispatch.ts:134-147`, where `reserveBody` at `:134` calls `precheck` at `:137` and then `reserveSyncBody` at `:147`), reserves the declared body size against a global and a per-client budget (`body-budget.ts:16`, called at `dispatch.ts:147`), allows one body per lease at a time, and reads exactly the declared number of bytes before the reader runs (`arguments.ts:189-201`; the body read is at `:196`). Those budgets count the declared body, not the reader's allocations, so the reader's allocation is still not covered by the reservation. The magnitude of the remaining exposure was not measured.
- **Suggested fix:** pass the body length to the reader and refuse a member larger than the bytes that remain; grow buffers as data arrives.

### F2: payload copies in archive validation

- **Location:** `packages/executor/src/workspace/sync-input.ts:49,102`; `sync.ts:250-278`.
- **Severity:** LOW (revised from MED, provisional). **Disposition:** open, cost restated.
- **Finding:** each payload is copied element by element in JavaScript (`copyBytes`) and again per file for hashing. The copy loop runs synchronously on the executor thread.
- **Limitation:** the original gave a memory multiple and a duration. Neither was measured, so both are withdrawn. The input is bounded by the lease transfer limit (`arguments.ts:66`, at most 512 MiB). Re-rate after measurement.
- **Suggested fix:** validate shape without copying payloads and hash from the existing view.

### F3: no length limits on names, paths or link targets

- **Location:** `packages/contract/src/schemas/data-plane.ts:63` (`workspacePath`), `:236` (link target); `packages/backends/src/linux/workspace-helper.ts:169-190`.
- **Severity:** MED. **Disposition:** open.
- **Finding:** the schema does not bound component length, total path length or link target length. A name that exceeds a filesystem limit would therefore be accepted by validation and fail at the publish step, after the removal phase, instead of as a clean rejection.
- **Limitation:** read from the code; not run. Consequences of a mid-publish failure are covered under F4.
- **Suggested fix:** enforce filesystem name and path limits in the schema and the helper's batch parser so the failure happens before the publish permit.

### F4: publish is not atomic

- **Location:** `packages/backends/src/linux/workspace-helper.ts:157-198`; `workspace-applier.ts:173-221,279-292`; `packages/executor/src/workspace/sync.ts:313-330,362-410`.
- **Severity:** LOW (revised from MED). **Disposition:** open, mechanism corrected.
- **Finding:** after the publish permit the helper removes paths and then renames entries one at a time, with no rollback. An error or cancellation part-way leaves a mix of old and new content.
- **Corrected mechanism:** the original attributed part of the exposure to workload processes changing directories during publication. That does not hold. `sync-apply` is exclusive in the node policy (`packages/node/src/data-plane/policy.ts:69`) and the Linux applier pauses the container for the whole publication (`workspace-applier.ts:188`). The partial state comes from the sequential publish itself.
- **Containment already present:** the executor marks the workspace not ready and in need of inspection before mutating (`sync.ts:326-328`) and again on lease failure. The backend retires the lease when publication was admitted and the helper finished unsuccessfully, or when the helper is unproven (`workspace-applier.ts:220-221`), and does not unpause in that case. A publish marker records the unproven state.
- **Limitation:** the retire path was read at its call site only; what retirement does downstream was not traced. The previous suggestion to force re-inspection is already implemented and is withdrawn.
- **Suggested fix:** document the failed-publish state in the contract; consider a single-point swap for sub-trees.

### F5: name collisions under case folding or normalization

- **Location:** `packages/contract/src/schemas/data-plane.ts:54` (`isSourceComponent`), `:84` (`sortedPaths`), `:250` (`validManifest`).
- **Severity:** LOW. **Disposition:** open.
- **Finding:** duplicate detection is exact byte equality and the denied-name check lowercases only. Paths that collide under Unicode case folding or normalization are distinct entries.
- **Limitation:** relevant only on a slot filesystem that folds case or normalizes names. The probe does not check for this, and the filesystems intended for slots were not inspected here.
- **Suggested fix:** reject non-normalized paths and fold-collisions; refuse such slot filesystems at provisioning or probe time.

### F6: binding record is serialized in one process only

- **Location:** `packages/backends/src/linux/workspace-slots.ts:174-181` (`exclusive`), `:227-283`.
- **Severity:** conditional. **Disposition:** open, assumption stated.
- **Assumption:** this matters only if more than one backend process or node can mutate the same slots root at the same time. It does not apply if exactly one writer is guaranteed. The code read does not enforce a single writer, and no deployment or embedder configuration was reviewed, so the deployment assumption is unchecked.
- **Finding:** `exclusive` is an in-process queue. The read-modify-write of the binding record has no cross-process lock, so concurrent writers could lose an update.
- **Severity by assumption:** MED if multiple writers are possible; otherwise a hardening item only.
- **Suggested fix:** advisory lock around every mutation, or record a writer identity and refuse a second writer.

### F7: quota attributes verified at probe time, not at bind

- **Location:** `packages/backends/src/linux/workspace-slots.ts:325-333,426-476`; `probe.ts:140-178`.
- **Severity:** LOW. **Disposition:** open.
- **Finding:** `allocate` requires only that the slot name is a directory (`stat` follows symlinks). Project attributes and limits are checked by the probe.
- **Suggested fix:** re-check project attributes on first bind; use `lstat` for the slot directory.

### F8: host-side slot code is not descriptor-relative

- **Location:** `packages/backends/src/linux/workspace-slots.ts:277,469`; `dependency-cache.ts:54-62`; `workspace-removal.ts:82,103`.
- **Severity:** LOW. **Disposition:** open, documentation item.
- **Finding:** slot bookkeeping uses path-based calls guarded by a lexical confinement check (`confinedIO`) or none. This is safe only if the slots root and slot directories are writable by the service user alone. The tenant controls only `<slot>/workspace`, and no tenant-reachable weakness was found.
- **Suggested fix:** use the descriptor-relative helpers for slot bookkeeping; document the ownership assumption.

### F9: dependency helper stdin is not capped

- **Location:** `packages/backends/src/linux/dependency-helper.ts:161`.
- **Severity:** LOW. **Disposition:** open.
- **Finding:** stdin is read whole and list lengths are not capped. The caller is the trusted host, so this needs a host-side defect.
- **Suggested fix:** cap input size and list length before parsing.

### F10: unguarded parse of dependency publish output

- **Location:** `packages/backends/src/linux/dependency-cache.ts:364-376`; `dependency-helper-process.ts:40-49`.
- **Severity:** LOW. **Disposition:** open.
- **Finding:** `publishResult` parses helper output without a guarded parse and throws on malformed output. Output size is capped and timeouts map to "unavailable". Numeric fields are checked as safe integers but have no upper bound.
- **Limitation:** whether every caller converts the thrown error to a failed outcome was not verified.
- **Suggested fix:** return an unavailable outcome on parse failure; bound the numeric fields by configured limits.

### F11: source launcher is less constrained than the entry launcher

- **Location:** `packages/backends/src/linux/helper-launcher.ts:46-69` vs `:93-96`.
- **Severity:** LOW. **Disposition:** open, development path only.
- **Finding:** the source launcher omits the config-isolation flag and the file validation and identity pinning that the entry launcher applies. No explicit working directory was found for the dependency helper.
- **Suggested fix:** align the source launcher with the entry launcher, set an explicit working directory, and refuse the source launcher outside development.

### F12: slot records are plain objects keyed by lease id

- **Location:** `packages/backends/src/linux/workspace-slots.ts:110-135,440-452,471`; `validation.ts:44`.
- **Severity:** LOW (latent). **Disposition:** open.
- **Finding:** records are plain objects keyed by identifiers whose accepted character set includes names that are also object-prototype member names. Latent, because lease ids are random with at least 128 bits (`docs/contracts/sandbox-v1.md:330`). Separately, `allocate` ignores an explicit slot argument when the lease is already bound.
- **Suggested fix:** use `Map` or null-prototype records with own-property checks; reject a conflicting explicit slot.

### F13: contract wording about path resolution

- **Location:** `docs/contracts/sandbox-v1.md:365`; `packages/backends/src/linux/workspace-fs.ts`.
- **Disposition:** withdrawn.
- **Reason:** the contract names `openat2` only as an example ("for example") and requires component-by-component resolution from an open handle without following symlinks. The implementation resolves one component at a time with no-follow opens, which is consistent with that requirement. The original reported a mismatch that does not exist.

### F14: unexpected entries in a slot directory are not inspected

- **Location:** `packages/backends/src/linux/workspace-slots.ts:469-470`.
- **Severity:** LOW. **Disposition:** open.
- **Finding:** on a fresh bind only the staging directory is reset. Other entries under the slot directory are not inspected. No code path that creates such entries was found.
- **Suggested fix:** at bind time, refuse or clean anything other than the workspace and staging directories.

## Sync input handling: checked and handled

By code reading, the reader, schema and executor together reject: unsafe path components and NUL bytes, invalid UTF-8, entry types other than file, directory and symlink, modes above `0o777`, symlink targets that are absolute or that resolve outside the tree or into protected names, content not listed in the plan, and exact duplicate paths. Archive uid and gid are ignored. Entry count and byte totals are capped (`transfer-limits.ts`) and checked against the lease's remaining storage. The reader consumes a raw tar; no decompression code was found on these paths. Name collisions and lengths are the exceptions (F3, F5).

## Helper protocol: checked

- **Workspace helper.** Framed stdin with a header cap, strict key counts, byte-for-byte comparison of each entry header with the batch, and exact payload sizes. Truncation before the publish permit changes nothing; after it, see F4. Exit codes outside the expected set during publication are treated as unproven, and exit 0 without the readiness byte is "unavailable". Host-parsed `measure-tree` output is matched strictly.
- **Dependency helper.** Dispatch checks the kind and protocol version string, argument counts are fixed per action, and stdout is capped except for the inputs action. Open items: F9, F10.

## Looked fine

- Descriptor-relative, no-follow access on the sync publish path, with staging in a checked directory beside the workspace.
- Removal refuses managed dependency views and their ancestors before the first unlink.
- Slot bindings: atomic write, bounded record size, strict decode, fail-closed on a corrupt record, held slots never allocated.
- Slot reuse requires no existing workspace directory; retirement removes the workspace through the descriptor-based helper.
- Per-slot quota uses a filesystem project, so leases in one process have separate quotas.
- The configured helper entry has owner and mode checks, identity pinning and config isolation.

## Not covered

- Mount, tmpfs, descriptor and process hygiene between leases (container create, stop and reap code was not read).
- Remaining parts of `workspace-removal.ts`, `workspace-source.ts`, `workspace-tree.ts`, slot adoption and the backend call sites.
- Inspection and revalidation output size caps, and the dependency tree walk (`dependency-tree.ts`).
- Data-plane transport limits beyond the sync-apply admission path rechecked for F1 and F2, including whether manifest arrays are bounded there.
- Git transfer (no such code under the listed paths).
- Helper entry validation beyond the file-level checks, and `probe.ts` beyond the slot checks.
- Runtime behaviour: nothing was run, and filesystem quota reporting on target filesystems was not checked. No deployment configuration was reviewed (see F6).
