# 0012. Generate MCP tool definitions from the contract schemas

- Status: proposed
- Date: 2026-12-30

## Context

An MCP server that projects the SDK's sandbox operations as tools must publish a JSON Schema `inputSchema` for each tool. Hand-written schemas would drift from the zod schemas in `@cell/contract` without anything failing. zod 4, pinned in `packages/contract/package.json`, converts a schema to JSON Schema with `z.toJSONSchema`, but the conversion drops every refinement and cannot express a `z.custom` check or the input of a transform. Exec's `argv` (checked element by element in a transform) and `env` (checked before any name becomes a property) are both of that kind.

The wire requests also carry the exec token. A tool's input is written by whatever drives the MCP client, so a token in it would be a credential passing through tool I/O.

## Decision

- `@cell/contract` generates `fixtures/mcp/tools.json` from its own zod schemas and pins it with `fixtures/mcp/tools.json.sha256`. A test regenerates it in memory and fails on any difference from either committed file. `bun run mcp-tools:generate` rewrites both.
- The tool set is the control-plane procedures a client calls (`sandbox.offer`, `acquire`, `renew`, `release`, `list`) and the data-plane verbs that take JSON arguments and no request body (`exec`, `signal`, `fs`). `sandbox.events` is a stream, `sandbox.drain` is an operator action, `hello`, `probe`, `sync-plan`, `sync-apply`, `prepare`, `git-in` and `sync-out` are steps of the transport, `attach` is interactive, `run` is an alias of `exec` and `gc` is node maintenance; none of them is a tool.
- A control-plane tool's input is the procedure's request schema. A data-plane tool's input is `{ leaseId, args }` with the verb's own `args` schema: the server maps the lease to the exec token it holds, and no tool input carries a token.
- Where zod cannot express a field, the generator takes its JSON Schema from a hint attached to that schema object. Generation fails on any other unrepresentable schema and on any schema that would come out as `{}`, which accepts anything.
- The text is deterministic: keys sorted at every level, two-space indent, one trailing newline.
- A server validates every call with `parseMcpToolInput`, which runs the contract's zod schema. `tools.json` describes inputs to clients; it does not decide what is accepted.

## Consequences

A change to a schema a tool uses fails the contract tests until `tools.json` and its pin are regenerated and committed, so the definitions cannot drift silently. Consumers that vendor `tools.json` can check it with `shasum -a 256 -c`. Because the refinements are not in `tools.json`, a client that validates against it alone will send inputs the server refuses; that is expected and must stay so. Adding a tool, or a field zod cannot express, needs a change to `src/mcp-tools.ts` and a regenerated file. The wire contract is unchanged: no verb, field or refusal changes, so `CONTRACT_VERSION` stays.

## Alternatives considered

- **Hand-written JSON Schema.** Rejected: nothing would notice drift.
- **The whole wire request as the tool input.** Rejected: it puts the exec token, and the verb that the tool name already gives, into tool input.
- **`unrepresentable: "any"` everywhere.** Rejected: unrepresentable fields would silently become `{}` and stop describing the input.
- **Validating calls against the generated JSON Schema.** Rejected: it would accept what only a refinement refuses, such as marker text in an identifier or a write to a managed path.
