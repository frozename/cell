# 0008. Export declared result files over the sandbox data plane

- Status: proposed
- Date: 2026-12-15
- Note: acceptance requires the independent review and the pre-production security review (#62) that the issue names. Until both are recorded, this decision stays proposed.
- Note: `docs/adr/` ends at 0007 and #111 plans 0008. This decision takes the next free number at merge; if #111 merges first, renumber this file and its references.

## Context

No Cell verb returns files. A lease's output is capped stdout and stderr plus an RC trailer. [Sandbox contract v1 §7](../contracts/sandbox-v1.md) records that dataset-result and UI-artifact export need a separate contract rather than an implicit transfer format. `sync-out` exists only in the schema: the node data plane rejects it, `check` and `build` never grant it, and no SDK or executor handler exists. A sandboxed computation therefore cannot hand back a table or report file.

The platform plan (WP-025, release R3) splits the work. Issue #167 drafts the contract. Issue #168 implements the node data-plane handlers, the executor export and the SDK client. frozename/llamactl#1668 consumes the result through llamactl's sandbox seam.

The draft must fit constraints the plan's evidence does not settle:

- Verbs are granted per kind through the closed `workspaceVerbs` table in `packages/contract/src/schemas/kinds-and-classes.ts`. There is no per-class verb grant, and flavours (`linux-container`, `darwin-native`, and so on) are OS/backend pairings, not policy units. The plan's phrase "a new class flavour of kind `check`" conflates the two.
- The data-plane error vocabulary in §4.7 is closed. Only `ExportTooLarge` was named in the plan, and it is not a member.
- Transfers are capped at 512 MiB (536870912 bytes), and the credential content policy covers both denied filenames and credential content.
- Grant, verb and data-plane changes require a security review. #62 is the review that must cover the new grant.
- No new network path may be added, and this issue enables nothing: the off position is that no kind or class grants the export verbs.

## Decision

The normative draft text is [Sandbox contract v1 §10, result export](../contracts/sandbox-v1.md#10-result-export-v11-draft-not-in-force), labelled `v1.1` and not in force. The decisions below are why it has that shape.

### Verbs and wire shape

Two new data-plane verbs, both served over the existing SSH exec channel:

- `export-plan`, with no arguments, returns a manifest of the declared output paths that exist, each with its SHA-256 digest and size, plus total bytes and total file count.
- `export-read`, with an explicit selection `{ paths }`, streams one PAX tar of exactly those paths. The structured reply line carries the tar byte count and the tar's SHA-256, followed immediately by exactly that many tar bytes, the same body pattern as `sync-out`.

The client declares its outputs at acquire time: `outputs: { paths, maxBytes, maxFiles }` on `sandbox.acquire`. The node binds the declaration to the lease; the lease's signed exec claims carry the export verbs only when the grant gates below pass. `export-read` selections must be a subset of the planned files. A path that was not declared and planned is refused, never streamed.

Exact declared paths, not globs or prefixes, keep the manifest deterministic, make digest verification a per-file check, and make the undeclared-path case an explicit wire-level refusal.

### Grant mechanism

Export requires two independent gates, both mandatory:

1. **Kind eligibility.** The closed per-kind verb table (§4) admits `export-plan` and `export-read` for `check` only. No other kind gains them; `build`, `scratch` and the reserved kinds stay out.
2. **Per-class opt-in.** `SandboxClass` (§3.1) gains an optional boolean `export`, default `false`. Only a class that sets `export: true` can be granted the verbs, and a class can never exceed its kind's eligibility.

A single class therefore gets the grant by setting `export: true` while its kind remains `check`. An acquire that declares `outputs` for a class without the grant is a malformed request and fails with the standard tRPC `BAD_REQUEST` envelope, which §4.7 maps to `client_error`; no new control-plane refusal code is introduced. The node re-checks the class grant on every `export-plan` and `export-read` call, as it re-checks the `gc` maintenance grant on each `gc` call, and any `exec` after a successful plan invalidates that plan. No kind or class grants the verbs today, so the default is off, and enabling waits on #168 and the security review (#62).

Rejected: a new class flavour (flavours are OS/backend pairings; inventing one would move the isolation baseline along the wrong axis), and granting every `check` class (a new data-return path needs class-granular default-off, not kind-granular all-or-nothing).

### Export directory and confinement

The node pins one reserved export directory per lease, the workspace-relative directory `.cell-export/`; declared, planned and selected paths are workspace-relative paths inside it. Export reads only from that directory. A declared path must resolve inside it, component by component from an open handle, without following symlinks, as §4 requires of every workspace path, and must survive the denied-filename and managed-path rules the `fs` verb already applies. The node checks each file through its open descriptor — regular file (S_ISREG) only, link count 1, no sparse or special files — and bounds its read to the size the descriptor reports. A path outside the directory, a symlink entry, a hard link, or a path that resolves through a link is refused as `reject`. The node never reads an undeclared location, and no export verb adds a network path.

### Caps and defaults

- `outputs.maxBytes` defaults to 536870912, the existing 512 MiB transfer cap, and `outputs.maxFiles` defaults to 1024. The schema carries both as optional fields with those defaults, so a declaration may omit them. A declaration may lower either bound but never raise it above them.
- The sum of declared file sizes is bounded by `maxBytes`, the planned file count by `maxFiles`, and the `export-read` tar body, including PAX overhead, by 512 MiB — the same constant the `maxBytes` default uses. Exceeding any bound is `quota`, never a partial stream. The declared caps refuse at `export-plan`; the tar cap refuses at `export-read`.

The transfer cap is the natural ceiling because export is a transfer. Defaulting `maxBytes` at that same number keeps one constant instead of inventing a second storage knob; a node may configure lower defaults under its own quota.

### Error mapping

The closed §4.7 vocabulary is unchanged. No new wire code ships; the plan's `ExportTooLarge` maps to `quota`, whose existing CLI mapping (exit 75, `DEFER client_error`) already means "exceeded a granted or storage limit".

| Condition                                                          | Code            |
| ------------------------------------------------------------------ | --------------- |
| Size cap, count cap or 512 MiB tar cap exceeded (`ExportTooLarge`) | `quota`         |
| Undeclared path in the selection or outside the export directory   | `reject`        |
| Symlink entry or path resolving through a link                     | `reject`        |
| Hard link, sparse file or special file                             | `reject`        |
| Denied filename or credential content in an exported file          | `reject`        |
| Lease released or expired                                          | `lease_invalid` |
| Lease preempted                                                    | `preempted`     |
| Verb not granted for the class                                     | `reject`        |
| Verb not implemented for this node or class                        | `unavailable`   |
| Conflicting live operation                                         | `unavailable`   |

### Credential content policy

The filename and content policy applies to every exported byte, at `export-plan` and again at `export-read`. A match refuses the whole export, as `sync-out` refuses a whole write-back, and never silently omits the matching file. Rejected: per-file omission, because silent omission would make plan and stream disagree, hide policy state from the client, and complicate digest verification.

### Relation to #123 (git write-back)

#123 adds node-side git write-back into a quarantine ref for committed source changes. Result export stays a separate mechanism: #123 moves repository state through Git objects, while export moves arbitrary declared artifact files with digests and sizes, read only from the export directory. The chosen shape is the dedicated verb pair above. Rejected: reusing `sync-out` or the #123 write-back for dataset results, because that would force artifact commits into the repository graph, couple export semantics to quarantine-ref policy, lose the declared-path digest framing, and widen a schema-only verb beyond its intent. The two mechanisms can coexist and neither implies the other.

### Versioning

The additions are labelled `v1.1`. §2 states that v1 has no minor level and that even additive changes are a bump, and the verb enum is a defined field, so publishing this draft requires amending §2 to admit minor levels. Until #168 lands and that amendment is accepted, §10 is a draft, is not normative, and no node implements or advertises the verbs. Contract-string comparison is exact, so a `v1.1` node and a `v1` peer correctly refuse to run work together.

### Conformance

This repository records conformance data as JSON corpus files under `packages/conformance/corpus/`, not a `*.vectors.ts` module. This draft ships `corpus/export.json` with the schemas and tests, covering at least: an undeclared path; the size cap; the count cap; a hard link; a symlink escape; per-file digests that equal the digests of the extracted member bytes, with the tar digest equal to the digest of the tar body, pinned to the bytes the existing PAX writer produces; and export after lease expiry. Each scenario carries the declaration, plan totals, selection or layout that makes §10 refuse it, and names the verb §10.2 or §10.3 refuses at: the declared caps at `export-plan`, the selection and stream rules at `export-read`. Each refusal case maps to a code in the table above. The verb-enum update and the runtime vectors land with the implementation (#168).

## Consequences

Dataset results and UI artifacts get one deterministic retrieval path with per-file digests, bounded size and count, and an explicit audit point at acquire time. The grant is double-gated, so enabling export is a per-class operator decision reviewed under #62, and reverting this change is a revert because nothing ships enabled.

The cost is two verbs, an acquire field and a class field that #168 must implement, test and conform, and a §2 amendment that must land before `v1.1` is real. The contract must never grow a third export path, a new wire error code, a read outside the export directory, or a new network path.

## Alternatives considered

- **A new class flavour for `check` with export.** Rejected: flavours pair an OS with a backend; export is a policy property of a class, and a new flavour would disturb the isolation baseline.
- **Grant the verbs to every `check` class.** Rejected: no default-off at class granularity for a new data-return path.
- **Reuse `sync-out` or the #123 git write-back.** Rejected above; artifacts are not commits and write-back is quarantine-ref scoped.
- **A dedicated `ExportTooLarge` wire code.** Rejected: §4.7 is closed, adding a code needs a new version, and `quota` already names the condition.
- **Omitting credential-matching files instead of refusing the export.** Rejected: silent omission breaks plan/stream agreement and hides policy state.
- **Inline base64 export instead of a tar stream.** Rejected: `fs` read caps at 1 MiB and artifacts may reach the transfer cap; one tar with digests reuses the existing PAX writer and body-framing pattern.
- **Glob or prefix declarations.** Rejected: exact paths keep the manifest deterministic and make undeclared paths an explicit refusal.
