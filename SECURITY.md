# Security policy

cell runs code that its operator does not trust (tests, builds and tools written by agents) on hosts that also hold things the operator does care about. Its whole purpose is to contain that code. This document says which versions are supported, how to report a vulnerability privately, and what cell does and does not promise.

## Supported versions

cell is pre-1.0 and ships a single line. Security fixes land on `main`; there are no maintenance branches.

| Version        | Supported            |
| -------------- | -------------------- |
| `main`         | yes                  |
| anything older | no; update to `main` |

## Reporting a vulnerability

Report privately, never in a public issue or pull request:

1. Open <https://github.com/frozename/cell/security/advisories>.
2. Choose **Report a vulnerability**.
3. Include the affected commit, the host OS and isolation flavour, reproduction steps and the impact you observed.

cell is maintained by one developer. There is no formal SLA; allow reasonable time for a response before any public disclosure, and coordinate disclosure in the advisory thread.

## Threat model

- **Untrusted:** everything that runs inside a sandbox, and everything it writes to its workspace.
- **Trusted:** the node operator, the executor process, and a client holding a valid lease credential, within the scope of that lease.
- **Goal:** a sandboxed process cannot read the operator's credentials or home directory, cannot reach the network unless its kind allows it, cannot exceed its resource limits, and cannot affect other sandboxes or the host's other workloads beyond the limits it was admitted with.

## Security posture

Every claim in this section must link to the source that implements it and the test that proves it. A claim without both is removed.

There are no claims yet: **no isolation backend is implemented.** Until this section lists one for your host OS, cell provides no isolation and must not run untrusted code.

## Repository checks

- The `security` workflow runs a Gitleaks 8.30.1 self-test (`scripts/test-secret-scan.sh`) and scans the complete Git history with inline `gitleaks:allow` comments ignored. The scanner binary is checksum-pinned and findings are redacted.
- The same workflow audits every locked dependency with `bun audit`, with no ignores.
- The `check` workflow and the pre-commit hook run `scripts/secret-scan.ts` over the working tree and the staged content.

Run them locally:

```bash
bash scripts/test-secret-scan.sh
gitleaks git . --log-opts=--all --config=.gitleaks.toml --redact=100 \
  --ignore-gitleaks-allow --gitleaks-ignore-path=/dev/null --no-banner
bun audit
bun run secrets:scan
```

## Out of scope

- Admission across nodes, inference protection and node inventory: they belong to the fleet layer that embeds cell (llamactl).
- Credentials the client owns (Git push, provider keys): they never enter a sandbox, by contract.
- Denial of service by an operator against their own node.
