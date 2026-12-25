# Credential-policy review

- Reviewed revision: `6b034ed9b19e0e77a1d1c9cc48c6e2e01a0ae9f1`. All line references are pinned to this revision (`6b034ed`).
- Part of the review record for #62 and #166. It closes neither issue.

Method: static inspection of the source and of the cited test assertions, for the `linux-container` backend and the node, executor, contract and SDK code on its path. One local check was run, for finding C1, and is described there. No other test, and no probe or Podman command, was run for this review, and nothing was run on a target host. These are code observations. They are not a sign-off and they certify nothing.

The policy under review is contract [section 6][contract-s6], rules 1, 4 and 5: no credential is transferred as workspace or command data, none appears in logs, argv, child stdin, child environment or the workspace, and a sandbox never sees operator or node credentials.

## Summary

The review did not confirm a HIGH finding. It records eight findings. Two are MEDIUM: a missing test for the node's content check on exec (C1, open) and stale source links in `SECURITY.md` (C7, resolved in the change that adds this review). Six are LOW: one more documentation finding resolved in the same change, three that stay open, and two accepted limitations.

The policy is a pattern policy. It refuses six families of credential-shaped content and a list of credential file names. It does not detect a secret outside those families. Every statement below is about those patterns and names only.

## Findings

Severity is the reviewer's reading of the affected guarantee. Report reproduction details privately under [SECURITY.md][security-report].

| ID  | Area                | Finding                                                                                                                                                                                                                 | Severity | Disposition                                                                                                                                                                                                 |
| --- | ------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| C1  | Inputs              | The node's content check on exec (argv, cwd, environment values and stdin) has no test in the node package. It is the only place on the node path that scans stdin.                                                     | MEDIUM   | Open (test gap). The check is present at this revision.                                                                                                                                                     |
| C2  | Outputs             | The node has a redaction function for log text, and its tests pass, but no source file calls it. Service log lines are not redacted; they rely on each call site printing no request value.                             | LOW      | Open.                                                                                                                                                                                                       |
| C3  | Command environment | No test asserts the complete environment a workload sees. The tests pin the Podman client's environment against a fake Podman, and the delivery of one allowed variable against real Podman.                            | LOW      | Open (test gap).                                                                                                                                                                                            |
| C4  | Inputs              | Workspace sync scans file content. It does not scan a symlink target or a path name. The `git-in` import does scan symlink targets, so the two import paths differ.                                                     | LOW      | Open. The contract's scan list names neither field, so this is a contract question, not a nonconformance.                                                                                                   |
| C5  | Inputs              | A caller that uses the backend directly gets the contract content check on argv, cwd and environment values, but no scan of stdin. The executor's value predicate is supplied by the embedder.                          | LOW      | Accepted boundary. The node path applies its own checks first.                                                                                                                                              |
| C6  | Command environment | The command's argv is part of the Podman client's argv and shows in host process listings. Allowed environment values sit in a host file for the life of the exec. Both hold only values that passed the pattern check. | LOW      | Accepted limitation. The [exec-path audit](linux-backend-audit-exec.md) states both facts in its answer 2; its findings 5 and 6 (environment file lifetime and directory permissions) are resolved by #247. |
| C7  | Documentation       | Four posture claims in `SECURITY.md` linked `paths.ts` as the unit configuration. Since #292 that file holds the probe's mount comparison and path validation; the unit configuration is in `podman-dialect.ts`.        | MEDIUM   | Resolved in the change that adds this review: the four links name `podman-dialect.ts`. No claim is widened.                                                                                                 |
| C8  | Documentation       | The `SECURITY.md` link to the forbidden-environment test carried a line range that now covers a different test.                                                                                                         | LOW      | Resolved in the same change: the link names the test and carries no line range.                                                                                                                             |

**C1.** The node parses exec arguments with the [wire schema][node-exec-args], which has no content check, and then applies [`credentialFree`][node-policy] before it calls the handler. Later layers repeat part of it: the executor applies its predicate to environment values, and the backend applies `ExecArgsSchema` to argv, cwd and environment values. Neither scans stdin. No test under `packages/node/test` sends credential-shaped command data through the data plane. As a check, the call to `credentialFree` was disabled in a scratch copy of this revision and the node package's tests were run locally (Bun 1.4.3, macOS): all 979 still passed. The end-to-end tests under `test/` were searched for such a case and none was found; they were not run. The contract schema that carries the same rule is [tested][contract-command-test] in the contract package. A fix is a test in its own change.

**C2.** [`redactCredentials`][node-redact] is defined and [tested][node-credentials-test], and is neither exported from the package nor called by any file under `packages/*/src`. The 33 uses of `console.error` in `packages/backends/src` and `packages/node/src` were read; the other packages have none. None interpolates an argv element, an environment value, stdin, file content or a token. Several print an error object, or a message that carries up to 4,096 characters of Podman's own stderr ([`podmanFailure`][process-failure]). What Podman writes there was not checked.

**C3.** The Podman client is spawned with an explicit environment and no inherited one ([`spawnClient`][process-spawn]): six fixed names from [backend construction][options-client-env] and the invocation marker. The [fake-Podman test][backend-test-min-env] pins that list. The [real-Podman test][real-env-test] reads one allowed variable inside a unit. Neither lists every variable a workload sees, so variables set by the image and Podman's own defaults are not covered by a test.

**C4.** [`validateEntry`][sync-validate] scans the bytes of a regular file. A symlink is compared with the planned target only, and the [manifest schema][contract-manifest] applies the file-name deny-list to regular files and no content check to paths or link targets. [`linkTarget`][git-link] in the `git-in` path scans the target. Contract section 6 lists file content, `argv`, `cwd`, environment values, `tag`, `repoKey` and `stdin`.

**C5.** [`validateSpawnArgs`][exec-validate] applies `ExecArgsSchema`, which omits stdin, and streamed stdin has no scan. [`rejected`][core-rejected] calls the `isCredentialValue` option; the [node service][registry-predicate] passes the node's [`isCredentialValue`][node-predicate].

**C6.** [`execCommand`][exec-command] appends the client argv after the fixed wrapper arguments and passes environment values by `--env-file`. The file is created exclusively with mode 0600 in a directory forced to 0700 ([`writeExecEnvFile`][env-write]). It is removed when the client exits and again in the caller's `finally` ([`executions.ts`][executions-remove]); removal is best effort, and a [sweep][env-sweep] removes a stale file left by a dead process after five minutes.

## Checked by inspection

Sources and test assertions below were **inspected, not run**, apart from the local check described under C1. Fake-Podman tests describe what the backend asks Podman to do, not what Podman enforces.

### Inputs

| Property                                                                                                                                 | Source inspected                                                                                          | Test inspected (not run)                                                                                                       |
| ---------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| One policy source: the file-name deny-list, six content patterns, and a byte scanner that reads fixed windows with overlap               | [`credential-policy.ts`][policy]                                                                          | [Byte-scan tests][policy-bytes-test] compare the chunked scanner with the whole-string patterns, including across window edges |
| No other source file under `packages/*/src` repeats a contract family marker in a regular expression                                     | [`credential-policy.ts`][policy]                                                                          | [Single-source test][single-source-test]                                                                                       |
| The request schemas apply the content check to argv, cwd, environment values, inline stdin, `tag` and `repoKey`                          | [`data-plane.ts`][contract-exec], [inline stdin][contract-inline], [`control-plane.ts`][contract-acquire] | [Command-field test][contract-command-test], [acquire test][contract-acquire-test]                                             |
| The node applies the check to argv, cwd, environment values and decoded stdin before an exec, and answers with a fixed message           | [`arguments.ts`][node-exec-args], [`policy.ts`][node-policy]                                              | None in the node package: see C1                                                                                               |
| Sync scans every uploaded regular file, and every file supplied from the content store, before any workspace mutation                    | [`sync-input.ts`][sync-validate], [`sync.ts`][sync-order]                                                 | [Sync test][sync-test] covers every pattern family (the fix in #143)                                                           |
| The SDK applies the deny-list and the content scan to a source file before it sends it, with fixed error text                            | [`client-local.ts`][sdk-local]                                                                            | [Local source test][sdk-local-test]                                                                                            |
| A denied file name is refused in the manifest and again by the backend's install protocol                                                | [manifest schema][contract-manifest], [`workspace-protocol.ts`][protocol-deny]                            | [File-name tests][contract-filename-test]                                                                                      |
| `git-in` runs Git in a short-lived unit with no network, no host mount and a fixed environment, and reads only its stdout                | [`git-import.ts`][git-import]                                                                             | [Importer argv test][git-import-test]                                                                                          |
| `git-in` applies the deny-list to regular files and the content scan to blobs and link targets of the head tree                          | [`git-tree.ts`][git-deny], [`linkTarget` and `importedEntries`][git-link]                                 | [Tree tests][git-tree-test]                                                                                                    |
| An import publishes only the head tree, through the same plan and apply as a sync, so the sync checks run again (the path added in #287) | [`runtime.ts`][runtime-git-in], [`handlers.ts`][node-git-in]                                              | [Runtime tests][git-runtime-test], [node tests][node-git-test]                                                                 |

### Command environment

| Property                                                                                                                         | Source inspected                                                                          | Test inspected (not run)                                             |
| -------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------- | -------------------------------------------------------------------- |
| A key must be on the allowlist and must not be reserved or carry a host-affecting prefix; a value must hold no NUL or line break | [`environment.ts`][environment]                                                           | [Environment tests][environment-test]                                |
| A reserved or malformed name on the allowlist is refused when the backend is constructed                                         | [`backend-options.ts`][options-allowlist]                                                 | [Backend tests][backend-test-allowlist]                              |
| Allowed values reach Podman by env file, never by argv; the invocation marker is the only named `--env`                          | [`execution.ts`][exec-command]                                                            | [Env-file tests][exec-env-test]                                      |
| The env file is private, holds the validated copy of the environment, and is removed on exit, on failure and by the sweep        | [`exec-env-file.ts`][env-write], [`executions.ts`][executions-remove], [sweep][env-sweep] | [Env-file tests][exec-env-test], [sweep tests][exec-env-sweep-test]  |
| The executor refuses a key outside its allowlist and a value its predicate matches, with a fixed message                         | [`core.ts`][core-rejected]                                                                | [Forbidden-environment test][structured-test]                        |
| The node's predicate is the contract policy plus token-shaped and labelled values                                                | [`credentials.ts`][node-predicate]                                                        | [Credential tests][node-credentials-test]                            |
| The Podman client gets six fixed variables and the marker, and helpers get the same six                                          | [`backend-options.ts`][options-client-env], [`process.ts`][process-spawn]                 | [Backend test][backend-test-min-env], [helper test][helper-env-test] |

### Mounts

At this revision the unit's bind arguments are built in `podman-dialect.ts` and `fetch-argv.ts`. `paths.ts` holds the probe's comparison of the mounts Podman reports.

| Property                                                                                                                                                         | Source inspected                                                                        | Test inspected (not run)                                                               |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------- |
| A lease unit binds one workspace directory, read-write, and the dependency tree or views, read-only, beside two bounded tmpfs volumes; image volumes are ignored | [`podman-dialect.ts`][dialect-create]                                                   | [Create test][backend-test-create]                                                     |
| The workspace bind is a direct child of the workspace root, which lies strictly below the state root                                                             | [`validation.ts`][validation-workspace], [`backend-options.ts`][options-roots]          | [Create test][backend-test-create] pins the bind source for one lease                  |
| The env-file directory and Podman's own home and configuration lie below the state root and are not a bind source                                                | [`backend-options.ts`][options-roots], [`podman-dialect.ts`][dialect-create]            | None located                                                                           |
| The probe fails on any bind beyond the expected set, and on a writable dependency bind                                                                           | [`paths.ts`][paths-mounts]                                                              | [Probe test][backend-test-probe-mounts]                                                |
| A fetch unit binds its staging tree and cache read-write and without exec, and its control directory read-only                                                   | [`fetch-argv.ts`][fetch-argv]                                                           | [Fetch argv test][fetch-argv-test]                                                     |
| The control directory holds the driver, a registry configuration with addresses only, and the scratch expectations                                               | [`fetch-unit.ts`][fetch-control]                                                        | [Registry configuration test][fetch-bunfig-test], [control-file test][fetch-unit-test] |
| A registry configuration with a token, or an address with user information, is refused; the proxy drops `authorization` request headers                          | [`dependency-preparer.ts`][preparer-auth], [`registry-proxy-request.ts`][proxy-headers] | [Preparer tests][preparer-test], [proxy test][proxy-test]                              |
| The `git-in` importer has no bind; its only writable space is a tmpfs                                                                                            | [`git-import.ts`][git-import]                                                           | [Importer argv test][git-import-test]                                                  |

### Outputs

| Property                                                                                                                                                                              | Source inspected                                                                                                                                                           | Test inspected (not run)                                                                                                                     |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| Workload stdout and stderr are relayed as bytes under the output cap; they are not scanned or redacted                                                                                | [`output.ts`][executor-output], [`result.ts`][node-reply]                                                                                                                  | [Stderr relay tests][node-stderr-test]                                                                                                       |
| Stderr lines that begin like a protocol marker are escaped, so a workload cannot forge an error line or a result trailer                                                              | [`stderr.ts`][node-stderr]                                                                                                                                                 | [Stderr relay tests][node-stderr-test]                                                                                                       |
| Data-plane error messages are fixed strings. A `git-in` refusal adds a short lower-case reason code, and a prepare refusal passes a helper diagnostic only when it is in a closed set | [`result.ts`][node-errors], [`core.ts`][core-errors], [`runtime.ts`][runtime-sync-error], [`git-in.ts`][git-refusal], [`dependency-helper-process.ts`][prepare-diagnostic] | [Structured exec test][structured-diagnostic-test] (a backend diagnostic does not reach the client), [refusal reason test][git-runtime-test] |
| The error schema refuses a message with credential content; a malformed control request gets the fixed text `Bad request`                                                             | [`errors.ts`][contract-errors], [`auth.ts`][control-bad-request]                                                                                                           | Not located in this review                                                                                                                   |
| The timeout marker names only one base name: the command's, or the next argument's when the command is `bun` or `bunx` and that argument is not a flag or a Bun subcommand            | [`markers.ts`][contract-marker]                                                                                                                                            | Not located in this review                                                                                                                   |
| The backend's validation error and the SDK's local refusals are fixed strings that name no value                                                                                      | [`execution.ts`][exec-validate], [`client-local.ts`][sdk-local]                                                                                                            | Not located in this review                                                                                                                   |
| The node lease journal is a closed schema: node, time, lease id, fixed codes and durations. It has no tag, argv, environment or token                                                 | [`lease-journal.ts`][journal]                                                                                                                                              | [Observability tests][journal-test]                                                                                                          |
| The SDK removes terminal control sequences from workload output before it prints it. It does not look for credentials                                                                 | [`terminal-sanitizer.ts`][sdk-sanitizer], [`run-client.ts`][sdk-run]                                                                                                       | [Sanitizer tests][sdk-sanitizer-test]                                                                                                        |

Related evidence, not part of this review: the `proc-probe` adversarial case starts a host process that carries a random value in its environment and argv, and fails if a workload can read it ([case source][proc-probe]). It passed in the `check (ubuntu-24.04)` job of workflow run 51733679024 for this revision. That is evidence for that CI runner only.

## What was read

- `packages/contract/src`: `schemas/credential-policy.ts` in full; the credential refinements in `schemas/data-plane.ts`, `schemas/control-plane.ts` and `schemas/errors.ts`; `markers.ts` for the timeout marker.
- `packages/executor/src`: `workspace/sync-input.ts` in full and the apply path of `workspace/sync.ts`; the request checks and error table of `exec/core.ts` and the relay in `exec/output.ts`; the `git-in` path and error mapping of `lease/runtime.ts`, and the refusal mapping in `lease/git-in.ts`; the error handling of `prepare/run.ts`.
- `packages/backends/src/linux`: `environment.ts`, `execution.ts`, `exec-env-file.ts`, `git-import.ts`, `fetch-argv.ts` and `paths.ts` in full; the unit create arguments in `podman-dialect.ts`; the policy checks of `git-tree.ts`; the environment and root handling in `backend-options.ts`; the exec preparation in `executions.ts`; the spawn and failure text in `process.ts`; the control files in `fetch-unit.ts`; the path validators in `validation.ts`; the registry configuration checks in `dependency-preparer.ts`, the header filter in `registry-proxy-request.ts`, the install entry check in `workspace-protocol.ts` and the diagnostic filter in `dependency-helper-process.ts`; every use of `console.error`.
- `packages/node/src`: `data-plane/policy.ts`, `data-plane/result.ts`, `data-plane/stderr.ts` and `lease-journal.ts` in full; the exec argument parser in `data-plane/arguments.ts`; the value predicate and the redaction function in `credentials.ts`; the parse failure in `control-plane/auth.ts`; every use of `console.error`.
- `packages/sdk/src`: the output path of `run-client.ts`, the policy comment and state machine head of `terminal-sanitizer.ts`, and the source checks in `client-local.ts`.
- Tests: the `// Kills:` lines and assertions of the tests linked above.

## What was not read

- Verbs the node does not implement at this revision: `attach`, `fs`, `sync-out` and the export verbs. Their contract text and schemas were not reviewed.
- The token and key code in `packages/node/src/credentials.ts` (minting, verification, key files), the control-plane handlers beyond the parse failure, and the lease store. The [node review](node-plane-audit.md) covers request framing, credentials and admission.
- The registry proxy, the fetch driver and the dependency cache, beyond the lines linked above. The [fetch](linux-backend-audit-fetch.md) and [proxy](linux-backend-audit-proxy.md) audits cover them.
- The workspace helper, the slot pool and the content store, beyond the validation order linked above. The [workspace audit](linux-backend-audit-workspace.md) covers the helper and slots.
- The sandbox image, the seccomp profiles, Podman and the kernel.
- The Darwin backends, the conformance package, the examples and the embedder.

## What the review does not show

- That no credential can enter a sandbox. The policy matches six pattern families and a list of file names. Any other secret passes, and so does a credential that is encoded, compressed or split: the scan reads raw bytes and decodes nothing.
- That the single-source test proves coverage. It finds a regular expression that repeats a family marker under `packages/*/src`. It does not find a hand-written matcher, and it does not show that every input path calls the policy.
- That workload output is free of credentials. Output is relayed as written. If a credential is in a sandbox, the workload can print it.
- What a workload's environment holds beyond the allowed values: see C3. The dependency root is an operator-chosen path that the backend binds read-only without confining it below the state root, so what it exposes is the operator's choice.
- How Podman parses the env file, whether it stores an exec session's environment, and what it writes to its own stderr and logs.
- Any runtime behaviour. Apart from the one local check in C1, no test was run, no race was exercised, and no target host was used. The cited tests describe intended coverage, not an observed result.
- Anything about a later revision. A change to a file linked above needs this review read again against it.

[contract-s6]: https://github.com/frozename/cell/blob/6b034ed9b19e0e77a1d1c9cc48c6e2e01a0ae9f1/docs/contracts/sandbox-v1.md#6-security-invariants
[security-report]: https://github.com/frozename/cell/blob/6b034ed9b19e0e77a1d1c9cc48c6e2e01a0ae9f1/SECURITY.md#reporting-a-vulnerability
[policy]: https://github.com/frozename/cell/blob/6b034ed9b19e0e77a1d1c9cc48c6e2e01a0ae9f1/packages/contract/src/schemas/credential-policy.ts#L1-L378
[policy-bytes-test]: https://github.com/frozename/cell/blob/6b034ed9b19e0e77a1d1c9cc48c6e2e01a0ae9f1/packages/contract/test/schemas/credential-policy-bytes.test.ts#L36-L185
[single-source-test]: https://github.com/frozename/cell/blob/6b034ed9b19e0e77a1d1c9cc48c6e2e01a0ae9f1/test/credential-policy-single-source.test.ts#L59-L72
[contract-exec]: https://github.com/frozename/cell/blob/6b034ed9b19e0e77a1d1c9cc48c6e2e01a0ae9f1/packages/contract/src/schemas/data-plane.ts#L346-L377
[contract-inline]: https://github.com/frozename/cell/blob/6b034ed9b19e0e77a1d1c9cc48c6e2e01a0ae9f1/packages/contract/src/schemas/data-plane.ts#L97-L107
[contract-manifest]: https://github.com/frozename/cell/blob/6b034ed9b19e0e77a1d1c9cc48c6e2e01a0ae9f1/packages/contract/src/schemas/data-plane.ts#L227-L246
[contract-acquire]: https://github.com/frozename/cell/blob/6b034ed9b19e0e77a1d1c9cc48c6e2e01a0ae9f1/packages/contract/src/schemas/control-plane.ts#L92-L107
[contract-errors]: https://github.com/frozename/cell/blob/6b034ed9b19e0e77a1d1c9cc48c6e2e01a0ae9f1/packages/contract/src/schemas/errors.ts#L49-L51
[contract-marker]: https://github.com/frozename/cell/blob/6b034ed9b19e0e77a1d1c9cc48c6e2e01a0ae9f1/packages/contract/src/markers.ts#L15-L31
[contract-command-test]: https://github.com/frozename/cell/blob/6b034ed9b19e0e77a1d1c9cc48c6e2e01a0ae9f1/packages/contract/test/schemas/adr-0006-boundaries.test.ts#L104
[contract-acquire-test]: https://github.com/frozename/cell/blob/6b034ed9b19e0e77a1d1c9cc48c6e2e01a0ae9f1/packages/contract/test/schemas/control-plane.test.ts#L109
[contract-filename-test]: https://github.com/frozename/cell/blob/6b034ed9b19e0e77a1d1c9cc48c6e2e01a0ae9f1/packages/contract/test/schemas/filename-policy.test.ts#L37-L61
[node-exec-args]: https://github.com/frozename/cell/blob/6b034ed9b19e0e77a1d1c9cc48c6e2e01a0ae9f1/packages/node/src/data-plane/arguments.ts#L49-L56
[node-policy]: https://github.com/frozename/cell/blob/6b034ed9b19e0e77a1d1c9cc48c6e2e01a0ae9f1/packages/node/src/data-plane/policy.ts#L131-L154
[node-errors]: https://github.com/frozename/cell/blob/6b034ed9b19e0e77a1d1c9cc48c6e2e01a0ae9f1/packages/node/src/data-plane/result.ts#L16-L32
[node-reply]: https://github.com/frozename/cell/blob/6b034ed9b19e0e77a1d1c9cc48c6e2e01a0ae9f1/packages/node/src/data-plane/result.ts#L78-L136
[node-stderr]: https://github.com/frozename/cell/blob/6b034ed9b19e0e77a1d1c9cc48c6e2e01a0ae9f1/packages/node/src/data-plane/stderr.ts#L1-L71
[node-stderr-test]: https://github.com/frozename/cell/blob/6b034ed9b19e0e77a1d1c9cc48c6e2e01a0ae9f1/packages/node/test/data-plane-exec-stderr.test.ts#L85-L145
[node-predicate]: https://github.com/frozename/cell/blob/6b034ed9b19e0e77a1d1c9cc48c6e2e01a0ae9f1/packages/node/src/credentials.ts#L268-L278
[node-redact]: https://github.com/frozename/cell/blob/6b034ed9b19e0e77a1d1c9cc48c6e2e01a0ae9f1/packages/node/src/credentials.ts#L280-L289
[node-credentials-test]: https://github.com/frozename/cell/blob/6b034ed9b19e0e77a1d1c9cc48c6e2e01a0ae9f1/packages/node/test/credentials.test.ts#L436-L447
[node-git-in]: https://github.com/frozename/cell/blob/6b034ed9b19e0e77a1d1c9cc48c6e2e01a0ae9f1/packages/node/src/node-service/handlers.ts#L34-L35
[node-git-test]: https://github.com/frozename/cell/blob/6b034ed9b19e0e77a1d1c9cc48c6e2e01a0ae9f1/packages/node/test/node-service-git-in.test.ts#L97-L150
[registry-predicate]: https://github.com/frozename/cell/blob/6b034ed9b19e0e77a1d1c9cc48c6e2e01a0ae9f1/packages/node/src/node-service/runtime-registry.ts#L177-L178
[journal]: https://github.com/frozename/cell/blob/6b034ed9b19e0e77a1d1c9cc48c6e2e01a0ae9f1/packages/node/src/lease-journal.ts#L48-L152
[journal-test]: https://github.com/frozename/cell/blob/6b034ed9b19e0e77a1d1c9cc48c6e2e01a0ae9f1/packages/node/test/node-observability.test.ts#L99-L175
[control-bad-request]: https://github.com/frozename/cell/blob/6b034ed9b19e0e77a1d1c9cc48c6e2e01a0ae9f1/packages/node/src/control-plane/auth.ts#L27
[sync-validate]: https://github.com/frozename/cell/blob/6b034ed9b19e0e77a1d1c9cc48c6e2e01a0ae9f1/packages/executor/src/workspace/sync-input.ts#L39-L98
[sync-order]: https://github.com/frozename/cell/blob/6b034ed9b19e0e77a1d1c9cc48c6e2e01a0ae9f1/packages/executor/src/workspace/sync.ts#L356-L426
[sync-test]: https://github.com/frozename/cell/blob/6b034ed9b19e0e77a1d1c9cc48c6e2e01a0ae9f1/packages/executor/test/workspace/sync.test.ts#L499
[core-errors]: https://github.com/frozename/cell/blob/6b034ed9b19e0e77a1d1c9cc48c6e2e01a0ae9f1/packages/executor/src/exec/core.ts#L22-L28
[core-rejected]: https://github.com/frozename/cell/blob/6b034ed9b19e0e77a1d1c9cc48c6e2e01a0ae9f1/packages/executor/src/exec/core.ts#L45-L58
[executor-output]: https://github.com/frozename/cell/blob/6b034ed9b19e0e77a1d1c9cc48c6e2e01a0ae9f1/packages/executor/src/exec/output.ts#L36-L44
[structured-test]: https://github.com/frozename/cell/blob/6b034ed9b19e0e77a1d1c9cc48c6e2e01a0ae9f1/packages/executor/test/exec/structured.test.ts#L554-L565
[structured-diagnostic-test]: https://github.com/frozename/cell/blob/6b034ed9b19e0e77a1d1c9cc48c6e2e01a0ae9f1/packages/executor/test/exec/structured.test.ts#L518-L528
[runtime-git-in]: https://github.com/frozename/cell/blob/6b034ed9b19e0e77a1d1c9cc48c6e2e01a0ae9f1/packages/executor/src/lease/runtime.ts#L523-L579
[runtime-sync-error]: https://github.com/frozename/cell/blob/6b034ed9b19e0e77a1d1c9cc48c6e2e01a0ae9f1/packages/executor/src/lease/runtime.ts#L98-L113
[git-refusal]: https://github.com/frozename/cell/blob/6b034ed9b19e0e77a1d1c9cc48c6e2e01a0ae9f1/packages/executor/src/lease/git-in.ts#L13-L24
[git-runtime-test]: https://github.com/frozename/cell/blob/6b034ed9b19e0e77a1d1c9cc48c6e2e01a0ae9f1/packages/executor/test/lease/runtime-git-in.test.ts#L126-L210
[git-import]: https://github.com/frozename/cell/blob/6b034ed9b19e0e77a1d1c9cc48c6e2e01a0ae9f1/packages/backends/src/linux/git-import.ts#L71-L178
[git-deny]: https://github.com/frozename/cell/blob/6b034ed9b19e0e77a1d1c9cc48c6e2e01a0ae9f1/packages/backends/src/linux/git-tree.ts#L189-L203
[git-link]: https://github.com/frozename/cell/blob/6b034ed9b19e0e77a1d1c9cc48c6e2e01a0ae9f1/packages/backends/src/linux/git-tree.ts#L312-L350
[git-tree-test]: https://github.com/frozename/cell/blob/6b034ed9b19e0e77a1d1c9cc48c6e2e01a0ae9f1/packages/backends/test/linux/git-tree.test.ts#L132-L303
[protocol-deny]: https://github.com/frozename/cell/blob/6b034ed9b19e0e77a1d1c9cc48c6e2e01a0ae9f1/packages/backends/src/linux/workspace-protocol.ts#L92-L98
[environment]: https://github.com/frozename/cell/blob/6b034ed9b19e0e77a1d1c9cc48c6e2e01a0ae9f1/packages/backends/src/linux/environment.ts#L6-L103
[environment-test]: https://github.com/frozename/cell/blob/6b034ed9b19e0e77a1d1c9cc48c6e2e01a0ae9f1/packages/backends/test/linux/environment.test.ts#L5-L23
[options-client-env]: https://github.com/frozename/cell/blob/6b034ed9b19e0e77a1d1c9cc48c6e2e01a0ae9f1/packages/backends/src/linux/backend-options.ts#L102-L109
[options-allowlist]: https://github.com/frozename/cell/blob/6b034ed9b19e0e77a1d1c9cc48c6e2e01a0ae9f1/packages/backends/src/linux/backend-options.ts#L110-L116
[options-roots]: https://github.com/frozename/cell/blob/6b034ed9b19e0e77a1d1c9cc48c6e2e01a0ae9f1/packages/backends/src/linux/backend-options.ts#L56-L84
[exec-command]: https://github.com/frozename/cell/blob/6b034ed9b19e0e77a1d1c9cc48c6e2e01a0ae9f1/packages/backends/src/linux/execution.ts#L20-L66
[exec-validate]: https://github.com/frozename/cell/blob/6b034ed9b19e0e77a1d1c9cc48c6e2e01a0ae9f1/packages/backends/src/linux/execution.ts#L68-L82
[env-write]: https://github.com/frozename/cell/blob/6b034ed9b19e0e77a1d1c9cc48c6e2e01a0ae9f1/packages/backends/src/linux/exec-env-file.ts#L40-L100
[env-sweep]: https://github.com/frozename/cell/blob/6b034ed9b19e0e77a1d1c9cc48c6e2e01a0ae9f1/packages/backends/src/linux/exec-env-file.ts#L129-L201
[executions-remove]: https://github.com/frozename/cell/blob/6b034ed9b19e0e77a1d1c9cc48c6e2e01a0ae9f1/packages/backends/src/linux/executions.ts#L74-L270
[exec-env-test]: https://github.com/frozename/cell/blob/6b034ed9b19e0e77a1d1c9cc48c6e2e01a0ae9f1/packages/backends/test/linux/exec-env.test.ts#L11-L164
[exec-env-sweep-test]: https://github.com/frozename/cell/blob/6b034ed9b19e0e77a1d1c9cc48c6e2e01a0ae9f1/packages/backends/test/linux/exec-env-sweep.test.ts#L130-L378
[process-spawn]: https://github.com/frozename/cell/blob/6b034ed9b19e0e77a1d1c9cc48c6e2e01a0ae9f1/packages/backends/src/linux/process.ts#L174-L184
[process-failure]: https://github.com/frozename/cell/blob/6b034ed9b19e0e77a1d1c9cc48c6e2e01a0ae9f1/packages/backends/src/linux/process.ts#L121-L130
[backend-test-create]: https://github.com/frozename/cell/blob/6b034ed9b19e0e77a1d1c9cc48c6e2e01a0ae9f1/packages/backends/test/linux/backend.test.ts#L96-L146
[backend-test-min-env]: https://github.com/frozename/cell/blob/6b034ed9b19e0e77a1d1c9cc48c6e2e01a0ae9f1/packages/backends/test/linux/backend.test.ts#L148
[backend-test-allowlist]: https://github.com/frozename/cell/blob/6b034ed9b19e0e77a1d1c9cc48c6e2e01a0ae9f1/packages/backends/test/linux/backend.test.ts#L508-L536
[backend-test-probe-mounts]: https://github.com/frozename/cell/blob/6b034ed9b19e0e77a1d1c9cc48c6e2e01a0ae9f1/packages/backends/test/linux/backend.test.ts#L617
[helper-env-test]: https://github.com/frozename/cell/blob/6b034ed9b19e0e77a1d1c9cc48c6e2e01a0ae9f1/packages/backends/test/linux/helper-entry-harness.test.ts#L90
[real-env-test]: https://github.com/frozename/cell/blob/6b034ed9b19e0e77a1d1c9cc48c6e2e01a0ae9f1/packages/backends/test/linux-real/backend.test.ts#L141-L146
[fetch-argv-test]: https://github.com/frozename/cell/blob/6b034ed9b19e0e77a1d1c9cc48c6e2e01a0ae9f1/packages/backends/test/linux/fetch-argv.test.ts#L90
[fetch-bunfig-test]: https://github.com/frozename/cell/blob/6b034ed9b19e0e77a1d1c9cc48c6e2e01a0ae9f1/packages/backends/test/linux/fetch-argv.test.ts#L167
[fetch-unit-test]: https://github.com/frozename/cell/blob/6b034ed9b19e0e77a1d1c9cc48c6e2e01a0ae9f1/packages/backends/test/linux/fetch-unit.test.ts#L34
[preparer-test]: https://github.com/frozename/cell/blob/6b034ed9b19e0e77a1d1c9cc48c6e2e01a0ae9f1/packages/backends/test/linux/dependency-preparer.test.ts#L223-L232
[proxy-test]: https://github.com/frozename/cell/blob/6b034ed9b19e0e77a1d1c9cc48c6e2e01a0ae9f1/packages/backends/test/linux/registry-proxy.test.ts#L182
[git-import-test]: https://github.com/frozename/cell/blob/6b034ed9b19e0e77a1d1c9cc48c6e2e01a0ae9f1/packages/backends/test/linux/git-import.test.ts#L74
[prepare-diagnostic]: https://github.com/frozename/cell/blob/6b034ed9b19e0e77a1d1c9cc48c6e2e01a0ae9f1/packages/backends/src/linux/dependency-helper-process.ts#L50-L55
[sdk-local-test]: https://github.com/frozename/cell/blob/6b034ed9b19e0e77a1d1c9cc48c6e2e01a0ae9f1/packages/sdk/test/concrete-local.test.ts#L270
[proc-probe]: https://github.com/frozename/cell/blob/6b034ed9b19e0e77a1d1c9cc48c6e2e01a0ae9f1/packages/backends/test/linux-real/adversarial/proc-probe.ts#L70-L110
[dialect-create]: https://github.com/frozename/cell/blob/6b034ed9b19e0e77a1d1c9cc48c6e2e01a0ae9f1/packages/backends/src/linux/podman-dialect.ts#L21-L117
[validation-workspace]: https://github.com/frozename/cell/blob/6b034ed9b19e0e77a1d1c9cc48c6e2e01a0ae9f1/packages/backends/src/linux/validation.ts#L78-L135
[paths-mounts]: https://github.com/frozename/cell/blob/6b034ed9b19e0e77a1d1c9cc48c6e2e01a0ae9f1/packages/backends/src/linux/paths.ts#L49-L99
[fetch-argv]: https://github.com/frozename/cell/blob/6b034ed9b19e0e77a1d1c9cc48c6e2e01a0ae9f1/packages/backends/src/linux/fetch-argv.ts#L16-L64
[fetch-control]: https://github.com/frozename/cell/blob/6b034ed9b19e0e77a1d1c9cc48c6e2e01a0ae9f1/packages/backends/src/linux/fetch-unit.ts#L608-L641
[preparer-auth]: https://github.com/frozename/cell/blob/6b034ed9b19e0e77a1d1c9cc48c6e2e01a0ae9f1/packages/backends/src/linux/dependency-preparer.ts#L62-L84
[proxy-headers]: https://github.com/frozename/cell/blob/6b034ed9b19e0e77a1d1c9cc48c6e2e01a0ae9f1/packages/backends/src/linux/registry-proxy-request.ts#L30-L40
[sdk-local]: https://github.com/frozename/cell/blob/6b034ed9b19e0e77a1d1c9cc48c6e2e01a0ae9f1/packages/sdk/src/client-local.ts#L121-L139
[sdk-run]: https://github.com/frozename/cell/blob/6b034ed9b19e0e77a1d1c9cc48c6e2e01a0ae9f1/packages/sdk/src/run-client.ts#L122-L144
[sdk-sanitizer]: https://github.com/frozename/cell/blob/6b034ed9b19e0e77a1d1c9cc48c6e2e01a0ae9f1/packages/sdk/src/terminal-sanitizer.ts#L1-L18
[sdk-sanitizer-test]: https://github.com/frozename/cell/blob/6b034ed9b19e0e77a1d1c9cc48c6e2e01a0ae9f1/packages/sdk/test/terminal-sanitizer.test.ts#L74-L193
