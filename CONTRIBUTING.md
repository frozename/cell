# Contributing to cell

The rules live in [AGENTS.md](AGENTS.md). This page covers setup and the gates.

## Prerequisites

| Tool     | Version    | Why                                                                          |
| -------- | ---------- | ---------------------------------------------------------------------------- |
| Bun      | 1.4.3      | the only runtime; CI pins the same version                                   |
| Git      | any recent | hooks run through husky                                                      |
| Gitleaks | 8.30.1     | optional locally; `bun run check:ci` needs it on `PATH` for the history scan |

## Getting started

```bash
bun install        # installs dependencies and the git hooks
bun run check:ci   # runs every blocking CI step locally, in CI order
```

## Gates

Every gate blocks. There is no advisory step and no warning budget.

| Gate                                     | Command                                              | CI job         |
| ---------------------------------------- | ---------------------------------------------------- | -------------- |
| Frozen lockfile                          | `bun install --frozen-lockfile`                      | `check`        |
| Credential scan (tree)                   | `bun run secrets:scan`                               | `check`        |
| Private identifier scan (tree)           | `bun run private-identifiers:scan`                   | `check`        |
| Private identifier scan (PR text)        | `bun scripts/private-identifier-scan.ts --pr-text`   | `pr-text`      |
| Format                                   | `bun run format:check`                               | `check`        |
| Lint, zero warnings                      | `bun run lint`                                       | `check`        |
| Typecheck, every project                 | `bun run typecheck`                                  | `check`        |
| Tests, one process per file              | `bun run test`                                       | `check`        |
| Gitleaks self-test and full-history scan | `bash scripts/test-secret-scan.sh`, `gitleaks git …` | `secrets`      |
| Dependency audit                         | `bun audit`                                          | `dependencies` |

`check` runs on Ubuntu 24.04 and macOS 15, because the isolation backends are per-OS. `bun run check:ci` reads the steps from `.github/workflows/`, so it cannot drift from CI. The `pr-text` job lives outside `check:ci` because it needs pull-request event context.

### The CELL_PRIVATE_DENY secret

The private-identifier scan merges an operator-managed deny list so names that must never appear in the repository fail the gate even when no built-in rule matches them. Locally the list lives in the git-ignored `.private-identifiers` file. In CI it is the `CELL_PRIVATE_DENY` repository secret: one literal per line, `#` comments allowed, operator-managed, never committed. Same-repository pull requests, pushes and scheduled runs set `CELL_DENY_REQUIRED=true` and fail when the secret is missing or empty; forked pull requests cannot read secrets, so they skip the literals with a `::notice::`.

## Dependency overrides

`package.json` `overrides` exists to pin a transitive dependency past every consumer's range when a released fix is not yet reachable for all of them. Each entry needs a reason and a removal criterion here.

- `minimatch` → `11.0.11`: without the override, `eslint-plugin-sonarjs`'s `^10.2.6` range pulls in minimatch 10.x, which is vulnerable (GHSA-g3hv-75wg-m249 needs ≥11.0.1, GHSA-c859-jr93-m5j4 needs ≥11.0.8); `bun audit` fails. Removal criterion: remove the override once every consumer's range accepts ≥11.0.8, then confirm `bun audit` stays clean.

## Hooks

- `pre-commit`: credential scan and private-identifier scan of staged content, then `bunx --bun lint-staged` (prettier check on every staged file, eslint on staged TypeScript and root `.mjs` config modules).
- `commit-msg`: strips tool attribution trailers.
- `pre-push`: format check, lint and typecheck.

Do not bypass them with `--no-verify`.

## Branches and pull requests

Branch off `main` and open a pull request. `main` requires the `check (ubuntu-24.04)`, `check (macos-15)`, `pr-text`, `secrets` and `dependencies` checks, an up-to-date branch and resolved review threads. Keep each pull request to one concern. Commit messages and pull request text stay neutral and technical: describe the change, not the process.
