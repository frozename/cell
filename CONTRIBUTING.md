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
| Format                                   | `bun run format:check`                               | `check`        |
| Lint, zero warnings                      | `bun run lint`                                       | `check`        |
| Typecheck, every project                 | `bun run typecheck`                                  | `check`        |
| Tests, one process per file              | `bun run test`                                       | `check`        |
| Gitleaks self-test and full-history scan | `bash scripts/test-secret-scan.sh`, `gitleaks git …` | `secrets`      |
| Dependency audit                         | `bun audit`                                          | `dependencies` |

`check` runs on Ubuntu 24.04 and macOS 15, because the isolation backends are per-OS. `bun run check:ci` reads the steps from `.github/workflows/`, so it cannot drift from CI.

## Hooks

- `pre-commit`: credential scan and private-identifier scan of staged content, then `bunx --bun lint-staged` (prettier check on every staged file, eslint on staged TypeScript and root `.mjs` config modules).
- `commit-msg`: strips tool attribution trailers.
- `pre-push`: format check, lint and typecheck.

Do not bypass them with `--no-verify`.

## Branches and pull requests

Branch off `main` and open a pull request. `main` requires the `check (ubuntu-24.04)`, `check (macos-15)`, `secrets` and `dependencies` checks, an up-to-date branch and resolved review threads. Keep each pull request to one concern. Commit messages and pull request text stay neutral and technical: describe the change, not the process.
