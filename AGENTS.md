# AGENTS.md

Rules for every contributor to cell, human or agent. This file is the single source of truth; `CLAUDE.md` and `CONTRIBUTING.md` point here. Read [docs/product.md](docs/product.md) for what cell is and is not, and [docs/architecture.md](docs/architecture.md) for the layers before writing code.

cell is a public repository. Never commit host names, user names, internal paths, credentials or session notes. `docs/notes/`, `docs/plans/` and `docs/quality/` are gitignored for that reason. The private-identifier gate (`bun run private-identifiers:scan`) enforces this on every commit and in CI.

## Stack

- **Runtime: Bun 1.4.3**, pinned once in `package.json` `packageManager`; the workflows set up the same version (`test/check-ci.test.ts`). No node, npm, yarn or pnpm. Tools run under Bun (`bun --bun eslint`, `bun --bun tsc`, `bunx --bun lint-staged`).
- **TypeScript 6, NodeNext ESM.** Relative imports carry the `.js` extension (`./env.js`). Packages export raw `src/*.ts`; there is no build step and no `dist/`.
- **Exact pins only.** Every dependency version is exact (no `^`, `~`, ranges). `bunfig.toml` sets `install.exact`. `test/workspace-layout.test.ts` enforces it.

## Layout

```
packages/
├── contract/     versioned contract: types, schemas, CONTRACT_VERSION. Pure: no host imports.
├── sdk/          client SDK over the contract.                     depends on: contract
├── conformance/  conformance suite every implementation must pass. depends on: contract, sdk
├── executor/     node executor: leases, exec, workspaces, backend selection. depends on: contract
├── backends/     isolation backends, src/<os>/ per host OS.        depends on: contract, executor
└── node/         transport-agnostic node-service handlers.        depends on: contract, executor, backends
scripts/          repository tooling (typecheck, test runner, secret scan, check:ci)
test/             repository meta-tests and the test preload (setup.ts)
examples/         runnable embedder examples
images/           the pinned Linux sandbox image Containerfile
docs/             product, architecture, ADRs, contracts
```

The dependency directions are the `LAYERS` table in `eslint.config.mjs`. eslint rejects any import outside it, and `test/workspace-layout.test.ts` rejects a `package.json` that disagrees with it. Changing a direction is an architecture change: write an ADR first.

## Commands

```bash
bun install                      # also installs the git hooks (husky)
bun run check:ci                 # every blocking CI step, in CI order. Green here = green in CI.
bun test ./packages/sdk/test/contract-match.test.ts   # one test file (preferred while working)
bun run test                     # every test file, each in its own process
bun run typecheck                # tsc on the root project and every package
bun run lint                     # eslint, zero warnings
bun run format                   # prettier --write
bun run secrets:scan             # credential scan of tracked files
bun run private-identifiers:scan # private-identifier scan of tracked files
```

Run tests per file while working. `bun run test` runs each file in its own process so a crash or leaked state in one file cannot hide another.

## Strictness rules

These are enforced by configuration and meta-tests. They are not negotiable per change.

- **No inline lint configuration.** `noInlineConfig` is on: `eslint-disable` comments do nothing and fail lint. A rule changes in `eslint.config.mjs`, in review, for the whole repository, or not at all.
- **No `@ts-ignore`, `@ts-expect-error` or `@ts-nocheck`.** Fix the type.
- **No `any`, no non-null assertions (`!`), no unsafe `any` flows.** Narrow `unknown` with type guards at boundaries.
- **No synchronous subprocesses** (`spawnSync`, `execSync`, `execFileSync`, `Bun.spawnSync`) anywhere, by named, default or namespace import or by any member access with those names. The executor must never block its event loop.
- **Environment variables only through the registry.** Only `packages/executor/src/env.ts` reads the environment; other executor code and `@cell/backends` call its `readEnv`. `@cell/contract`, `@cell/sdk` and `@cell/conformance` never read the environment: they take configuration as arguments. `process.env`, `Bun.env`, `import { env } from "node:process"` or `"bun"`, and any other reference to the `process` global, are lint errors everywhere else in `packages/` (src and tests); the platform files may reference `process` for `process.platform` only. `@cell/contract` references neither `process` nor `Bun`. Every `CELL_*` name must be registered in the registry with a description and a sensitivity flag; `test/env-inventory.test.ts` fails on any unregistered name anywhere in the repository.
- **Platform-specific code only in `packages/backends/src/<os>/`.** `process.platform`, `os.platform`, `os.type`, `os.release` and `os.version`, by named, default or namespace import or as a property, are lint errors everywhere else, except the OS dispatch in `packages/backends/src/index.ts`.
- **No dynamic `import()`.** It bypasses the layer rules. The single exception (`test/repo.ts` loading `eslint.config.mjs`) is documented in `eslint.config.mjs`. `require`, `import.meta.require`, `createRequire`, `getBuiltinModule` and `eval` are banned everywhere, with no exception.
- **Package tests are inside their layer.** `packages/<pkg>/test/` may import its own package, its own helpers and `bun:test`, and nothing its `src/` may not.
- **Untrusted paths.** `security/detect-non-literal-fs-filename` stays on in runtime code. File access with a computed path goes through a validating boundary that confines it to the workspace. Repository tooling and tests are exempt because they only touch repository and temp paths.
- **No TODO, FIXME, HACK or XXX comments.** Open an issue instead.
- **Size limits.** 700 lines per file, 120 per function, cognitive complexity 12.
- **No default exports, no mutable exports, no import cycles, no relative imports into another package.**

## Lint limits

The rules above are static: they see names, not values. Each of these reaches the environment or the host without naming anything a rule can match, so a reviewer must check for it explicitly in every change outside the registry and the platform files:

- **Reading the environment or the host through I/O.** `Bun.file("/proc/self/environ")` or any file under `/proc` or `/sys`, spawning `printenv`, `env`, `uname` or `sw_vers`, and the `$` shell from `bun`.
- **Runtime globals that carry platform information.** `navigator` (`userAgent`, `platform`), `Bun.version`, `process.versions` and `process.arch` in the platform files, and any object a dependency hands back that wraps `process`.
- **Values passed in.** A function that receives `process.env` or `process` from its caller reads them legitimately as an argument; the check is at the call site.

## Gates

- **Never change a gate to make CI pass.** Do not raise a size limit, relax a tsconfig flag, add an eslint override, add a `bun audit --ignore`, add a gitleaks allowlist entry, or skip a test to get green. Fix the code. If a gate is wrong, change it in its own PR with the reason.
- **Never `--no-verify`.** If a hook fails, investigate it.
- An unavoidable `bun audit` ignore or gitleaks allowlist entry needs an issue, a written removal criterion next to it, and (for gitleaks) a negative control in `scripts/test-secret-scan.sh`.

## Testing

- **Test first.** Write the failing test, see a real assertion fail (a compile error does not count), write the minimal implementation, see it pass.
- **Every test names the mutation it kills**, in a `// Kills:` comment directly above `test(...)`: the production change that would make it fail. `test/test-discipline.test.ts` enforces it. A test that kills no plausible mutation is not worth keeping.
- `bun:test` only. No focused, skipped, conditional, todo or failing variants (`only`, `skip`, `skipIf`, `todo`, `todoIf`, `if`, `failing` on `test`, `it` and `describe`): lint rejects them. `test`, `it`, `describe` and `expect` are imported by name and used under that name: no alias, namespace import, local copy or re-export, which would hide a variant from lint. Parameterised tests (`test.each`) need a `// Kills:` comment too.
- Every test makes at least one assertion: the preload calls `expect.hasAssertions()` before each test.
- Do not mock `Bun.spawn`. Put a fake binary on `PATH` and spawn it for real. Servers bind `127.0.0.1` on a random port.
- `test/setup.ts` is preloaded by every `bunfig.toml` (`test/preload.test.ts` checks it). It refuses to run under a Bun other than the `packageManager` pin, points `CELL_ROOT` at a throwaway directory and deletes it afterwards. No test may touch the real state root; `test/storage-isolation.test.ts` checks it. `check:ci` refuses an unpinned Bun as well.
- Isolation backends are tested against the real mechanism on the matching CI runner (rootless podman on Linux), not against a mock of it. The macOS backends probe unavailable until they land; each must ship with tests against its real mechanism on the macOS runner.

## Credentials

- Never put a credential in a sandbox, a fixture, a log line, an error message or a test. Error messages name what could not be found; they never echo a value.
- Test sentinels that look like credentials are assembled at runtime (`"ghp_" + body`) so the file never contains the shape.
- The pre-commit hook scans staged content; CI scans the working tree and the full Git history (Gitleaks, inline `gitleaks:allow` ignored).

## Private identifiers

- `bun run private-identifiers:scan` scans tracked files and untracked non-ignored files for private shapes: home or volume paths (the sandbox home is exempt), private-network addresses, mDNS hostnames and email addresses outside the public GitHub noreply domains and reserved example domains. Findings print the file, line and category, never the matched text. The pre-commit hook scans staged content; CI scans the working tree and all refs' history on both OSes. Oversized or unreadable files fail closed.
- An operator can add their own literals through `.private-identifiers` in the repository root: one literal per line, `#` comments and blank lines ignored. The file is gitignored and must never be committed; the scanner loads it when present and the scan is clean without it.

## Contract changes

The contract (`packages/contract`, `docs/contracts/`) is the only coupling between cell and its users. Behaviour changes to a published contract need, in the same PR:

1. a contract version bump (`CONTRACT_VERSION`) and the versioned document in `docs/contracts/`;
2. updated fixtures;
3. a green `@cell/conformance` run, and a note for the consumers' pinned conformance tests (llamactl and penumbra) to move to the new version.

Before publication, the draft may be revised without a version bump, fixture changes or a conformance run. Publication still requires the schemas and passing conformance suites. Editorial fixes that change no behaviour need no bump. See [docs/contracts/README.md](docs/contracts/README.md) for the versioning policy.

## Code style

- No comments explaining WHAT the code does. Comments are for WHY: constraints, workarounds, non-obvious decisions.
- No backwards-compatibility shims when removing something. Delete it entirely.
- No error handling for things that cannot happen. Validate at boundaries (CLI arguments, the network, files, environment), not in internal code.
- Do not design for hypothetical future requirements. Three similar lines beat a premature abstraction.
- Zod 4 at boundaries once the contract schemas land: `z.record(z.string(), z.unknown())`, `z.discriminatedUnion` with explicit literals.

## Commits and pull requests

- Branch off `main`; never commit to `main` directly, never force-push it. `main` is protected by a ruleset that requires every CI check.
- One slice per commit and one concern per PR.
- Conventional commits, scoped by package: `feat(executor): …`, `fix(sdk): …`, `chore(repo): …`. Neutral, imperative subject lines that describe the change, not the process.
- **No attribution.** No `Co-Authored-By` lines for tools, no "Generated with" footers, no session links. `.husky/commit-msg` strips them.
- Never amend a pushed commit.
- Run `bun run check:ci` before pushing.

## Architecture decisions

Record a decision that changes a layer, a dependency direction, the contract, the threat model or a product rule as an ADR in `docs/adr/` (copy `0000-template.md`, take the next number). ADRs are immutable once accepted; a later ADR supersedes an earlier one.

## Planning a slice

For anything larger than a single change, write the plan before the code:

1. **Problem**: what is wrong or missing, with evidence.
2. **Decision table**: the options considered and why one was chosen.
3. **Architecture**: which layer and package, and the dependency directions it uses.
4. **Schemas**: contract or config shapes, if any change.
5. **Test surface**: the failing tests first, each with the mutation it kills.
6. **Risks**: what could break, and for whom.
7. **Sequence**: the commits, each independently green.

## What to avoid

- Importing across layers, or reaching into another package's `src/`.
- Host-specific behaviour outside `packages/backends`.
- Creating Markdown files nobody asked for.
- Fleet concerns (placement across nodes, inference-aware admission, node inventory). They belong to llamactl; see [docs/product.md](docs/product.md).
- Widening what users import. Clients use only `@cell/contract` and `@cell/sdk`; embedders use only the public entry points of `@cell/node`, `@cell/executor` and `@cell/backends` (see [docs/product.md](docs/product.md)).
