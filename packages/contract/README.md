# @cell/contract

## Purpose

The versioned sandbox contract: the zod schemas, constants and pure helpers that clients and nodes share. It is the only coupling between a client and a node. The package is pure: it imports no `node:*` module, no `bun` module and does not read the environment, so it runs in any JavaScript runtime. The prose version of the contract is `docs/contracts/sandbox-v1.md` in the repository.

## Stability

Pre-alpha. The package is private and versioned `0.0.0`. The sandbox v1 contract is a draft until its schemas and conformance suites are published; before publication it may be revised without a `CONTRACT_VERSION` bump. After publication, any change to a verb, field, exit code, refusal reason or event shape is a new contract version (see `docs/contracts/README.md`). Everything reachable from the entry points below is public; everything else under `src/` is internal.

## Entry points

The main entry point is `@cell/contract` (`src/index.ts`). It exports runtime values in these groups:

- **Version and flavours.** `CONTRACT_VERSION`, `isContractVersion`, `FLAVOURS`, `isFlavour`, `MAX_TRANSFER_BYTES`.
- **Data-plane protocol.** `DATA_PLANE_PROTOCOL`, the protocol number a node reports in its `hello` response.
- **Exit table.** `EXIT_TABLE`, loaded from `fixtures/sandbox-v1/exit-table.json`.
- **Markers and trailer.** `formatTimeoutMarker`, `formatDeferMarker`, `neutralizeChildLine`, `neutralizeChildText`, `parseMarkers`, `outputLines`, `finalLineStart`, `protocolStart`, `encodeRcTrailer`, `parseRcTrailer`.
- **MCP tool definitions.** `MCP_TOOL_NAMES`, `isMcpToolName`, `parseMcpToolInput`, `mcpToolsJson`, `mcpToolsPinLine`. See below.
- **Archives.** `prepareArchive`, the deterministic PAX writer for `sync-apply` bodies; `prepareExportArchive`, which writes the `export-read` body of section 10.3; and `exportArchiveBytes`, which sizes that body from member paths and sizes alone.
- **Schemas.** Control-plane, data-plane, error, export, node-service, claim, kind, class and verb schemas, named `*Schema`, with the helpers that go with them (`encodeDataPlaneError`, `decodeDataPlaneError`, `decodeExecToken`, `replaySandboxEvents`, `hasNoCredentialContent`, `hasNoCredentialContentPaced`, `isDeniedFileBasename`, and similar).

A second entry point, `@cell/contract/untrusted` (`src/untrusted/index.ts`), gives bounded work for untrusted text:

- **Tables.** `KeyedMap` and `KeyedSet` stand in for `Map` and `Set` where the keys come from outside. They keep the order of insertion. A table is packed when it fills up or when most of its entries have been removed. Compare two of them by their entries (`[...map]`): an equality helper sees no own properties on either.
- **JSON.** `JsonReader` reads JSON in steps of a given size, within limits on values and nesting, and reports repeated names. Names that are compared count again towards the size of a step, so reading can take more steps than the text alone needs. Property names come from a list the caller gives; any other becomes `unknownName`, and the objects of names listed as `maps` come as `JsonEntries`. `textBytes` limits the texts that a check gives, so that what it holds stays small, and `numberBytes` limits every number, because one is turned into its value at once. `decodeJsonString` decodes one string token.
- **Export tar.** `readExportTar` reads an `export-read` tar body from a stream and accepts only the bytes the contract's export writer produces. It gives each member's path, size and SHA-256, passes the member's bytes to an optional `onData` as they arrive, and holds at most one source chunk and one header run. Any other byte refuses the whole body with an `ExportTarError` whose `reason` names the check, and a member that would cross `maxBytes` or `maxFiles` is refused before its bytes are read. The source must make progress: more than 1024 empty chunks in a row refuse the body as `stalled`. On a refusal, or when `onData` throws, the reader returns the source's iterator, so a generator's `finally` block runs. The reader checks only the sync path grammar and byte order the writer enforces: it does not confine paths to the export grammar, the export directory or the selection. A caller must check every member's path, size and SHA-256 against the plan before using any of it, as section 10.3 of the contract requires.

Types are exported alongside the values and are erased at runtime.

## Export lock

`test/entry-exports.test.ts` imports the entry point as a namespace and compares its runtime keys with a literal list. Adding, renaming or removing an export fails that test until the list is updated in the same change. `test/untrusted-exports.test.ts` does the same for `@cell/contract/untrusted`.

## Exit-table pin

`fixtures/sandbox-v1/exit-table.json.sha256` holds the sha256 of `exit-table.json`, in the format `shasum -a 256 -c` reads. `test/exit-table-pin.test.ts` hashes the fixture's raw bytes and fails when they no longer match the pin, even after a one-byte or whitespace-only edit. To change the table on purpose, edit the fixture, then regenerate the pin from `fixtures/sandbox-v1` with `shasum -a 256 exit-table.json > exit-table.json.sha256` and commit both together, along with what the contract policy in `docs/contracts/README.md` requires for a fixture change. Consumers that vendor the table and pin its digest must re-vendor it and refresh their own pin.

## MCP tool definitions

`fixtures/mcp/tools.json` holds one MCP tool definition (`name`, `description`, `inputSchema`) for each client sandbox operation, generated from the zod schemas with `z.toJSONSchema` in `src/mcp-tools.ts`. The operations are the control-plane procedures a client calls (`sandbox_offer`, `sandbox_acquire`, `sandbox_renew`, `sandbox_release`, `sandbox_list`) and the data-plane verbs that take JSON arguments and no request body (`sandbox_exec`, `sandbox_signal`, `sandbox_fs`). A data-plane tool takes `{ leaseId, args }`, where `args` is the verb's arguments: the server holding the grant supplies the exec token, so no credential is part of a tool's input. [ADR 0012](../../docs/adr/0012-generate-mcp-tool-definitions-from-the-contract-schemas.md) records the choice.

The text is deterministic: keys sorted at every level, two-space indent, one trailing newline. `fixtures/mcp/tools.json.sha256` pins it in the format `shasum -a 256 -c` reads. `test/mcp-tools.test.ts` regenerates the text in memory and fails when it or the pin differs from the committed files, so a schema change must regenerate both: run `bun run mcp-tools:generate` from the repository root and commit the two files together.

JSON Schema cannot express the schemas' refinements (marker-safe text, denied paths, credential content and others), so `tools.json` accepts inputs the contract refuses. A server must validate every call with `parseMcpToolInput(name, input)`, which uses the zod schema, and never with `tools.json` alone.
