# 0005. Fix v1 framing and the sandbox isolation baseline

- Status: accepted
- Date: 2026-12-08
- Accepted: 2026-12-14

## Context

The v1 draft separates an authoritative child result from SSH or policy failure. Implementations still need to agree on the bytes that establish completion, how input ends and how the output cap is reported. A child can print a marker or exit 124 on its own. Workspace reuse also needs a precise definition of a completed apply, and the isolation baseline must not depend on which backend is selected.

## Decision

- Require exact ASCII, LF-terminated final RC and ERR lines. Keep ERR messages nonempty, printable ASCII and free of `@@`. Report reaching the output cap with a separate node-owned line without changing the command outcome.
- The node computes the timeout line from the request. The client accepts it only immediately before a valid rc 124 trailer and only if the line matches its own computation byte for byte. The CLI emits its own line for a verified timeout, never the node's bytes. Rc 124 on its own is a child exit.
- Treat SSH stdin EOF as a half-close. For `exec` and its alias the client sends EOF after the header and the node closes child stdin after the inline input. Reject excess bytes on non-streaming requests.
- Delete every planned `remove` entry in `sync-apply`. Use nonnegative integer Unix milliseconds in manifests and truncate PAX mtimes toward zero at millisecond precision before comparing.
- Require a sandbox UID separate from the node service and SSH account UIDs. For rootless containers require a nonzero in-container UID mapped to a subordinate UID. Enforce no-new-privileges and drop all capabilities, with equivalent restrictions on other privilege models. Permit no runtime socket, `/dev/kvm` or host mount other than the lease workspace and read-only dependency tree. Refuse reserved kinds and runtime network policies with `KindNotOffered`, without substitution.
- Interpret the CLI outcome from rc, stderr and check class. Keep runner outcomes outside the interpreter. Fix the admission fields, tag, working directory, argv and timeout mapping in section 5.1 and leave the remaining CLI mappings open.

## Consequences

The executor and SDK must agree on byte framing and on the difference between a write-half close and a disconnect. The cap remains observable without overloading a child rc or the terminal status grammar. Backend implementations must prove the UID, privilege and host-access constraints before offering a class. The frozen exit table does not change: the new output-limit line is data-plane metadata, not a CLI verdict marker. Publication still requires passing conformance suites.

## Alternatives considered

- Inferring timeout from rc 124 or forwarding node stderr as the CLI marker would let a child exit or lookalike be mistaken for runner status.
- Silent clipping would hide that the cap was reached. Returning `quota` would mask an otherwise authoritative child result.
- Leaving SSH stdin open after a non-streaming header would prevent the node from verifying end of input before acting. Treating EOF as a disconnect would kill work that needs no more input.
- Allowing backend-specific privilege exceptions or substituting a different network policy would let an offered class run outside its declared isolation policy.

See [Sandbox contract v1](../contracts/sandbox-v1.md) for the normative rules.
