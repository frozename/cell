# cell: architecture

This document fixes the layers, the packages, and the directions in which they may depend on each other. The implemented layers are enforced by `eslint.config.mjs` (the `LAYERS` table and the restricted imports and properties) and by `test/workspace-layout.test.ts`. A change to them needs an ADR.

## Layers

```
sdk ──────────► contract
conformance ──► contract, sdk
executor ─────► contract
backends ─────► contract, executor
node ─────────► contract, executor, backends
```

Arrows point from a package to what it may import.

| package             | may import                      | purpose                                                                                   |
| ------------------- | ------------------------------- | ----------------------------------------------------------------------------------------- |
| `@cell/contract`    | nothing (no `node:*`, no `bun`) | the versioned contract                                                                    |
| `@cell/sdk`         | contract                        | client SDK                                                                                |
| `@cell/conformance` | contract, sdk                   | the suite every implementation must pass                                                  |
| `@cell/executor`    | contract                        | leases, exec, workspaces, caches, GC, backend selection, the `IsolationBackend` interface |
| `@cell/backends`    | contract, executor              | one implementation of `IsolationBackend` per flavour                                      |
| `@cell/node`        | contract, executor, backends    | transport-agnostic sandbox contract handlers                                              |

The `@cell/node` layer is defined by [ADR 0006](adr/0006-close-node-service-contract.md). A future `@cell/standalone` will compose `@cell/node` as its single-host embedder using static configuration and local host measurements.

## Module boundaries

- **The contract is pure.** It runs in any JavaScript runtime and is safe for clients to import. Host access in it is a lint error.
- **Clients never see node internals.** `sdk` and `conformance` cannot import `node`, `executor` or `backends`; they talk to a node only through the contract.
- **Node handlers enforce the contract independent of transport.** The public entry points of `@cell/node` verify control credentials and exec tokens, mint exec tokens, decide admission with a pure function, enforce replay protection and workspace/FS policy, and own the lease state machine. `@cell/executor` owns the lifecycle of local resources, workspaces and processes and calls the backends for host isolation.
- **The node owns admission.** `@cell/node` owns the acquire queue, priority-pending state and re-evaluation loop through the `waitMs` deadline. It queries the embedder's gate-input provider on every admission evaluation for measurements (load1, host memory available, swap percentage and guard band). The node owns the thresholds, including the configured host memory reserve, rather than accepting an admission decision from the embedder.
- **The executor is platform-neutral.** It defines `IsolationBackend` and selects among backends; it never names an OS. `runStructuredExec` streams raw stdout and stderr under a shared byte cap and returns either a child result or a structured refusal. The node data plane owns SSH stderr escaping and protocol trailers.
- **Platform code lives under `packages/backends/src/<os>/`.** `linux/` holds the rootless podman backend; `darwin/` contains placeholders for the native macOS, Linux guest and macOS VM backends. Their probes currently return unavailable. `process.platform`, `os.platform`, `os.type`, `os.release` and `os.version`, whether reached by a named, default or namespace import of `node:process` or `node:os` or as a property, are a lint error everywhere else, except the one dispatch in `packages/backends/src/index.ts` that picks the OS directory.
- **The environment is read in one file**, the registry `packages/executor/src/env.ts`, which lists every `CELL_*` name. Other executor code and `@cell/backends` read through its `readEnv`; `@cell/contract`, `@cell/sdk` and `@cell/conformance` never read the environment and take their configuration as arguments. `process.env`, `Bun.env`, `import.meta.env`, `globalThis.process.env`, `import { env }` and a default or namespace import of `node:process` or `bun` are a lint error everywhere else in `packages/`. So is any reference to the `process` global (a local copy, `Reflect.get`, a property descriptor) or taking `process` or `Bun` off `globalThis`, outside the registry and the platform files. `@cell/contract` may not reference `process` or `Bun` at all.
- **No dynamic `import()`, `require`, `import.meta.require`, `createRequire`, `getBuiltinModule` or `eval`** in packages, tests or scripts: each would bypass the layer rules. The one exception, `test/repo.ts` loading `eslint.config.mjs`, is documented in that config.
- **No cross-package relative imports.** Packages import each other as `@cell/<name>` through their `exports` map.

## Flavours and backends

| flavour           | host  | backend directory     | intended kinds                                                                |
| ----------------- | ----- | --------------------- | ----------------------------------------------------------------------------- |
| `linux-container` | Linux | `backends/src/linux`  | check, build, terminal, scratch in v1; eval, service and agent reserved in v1 |
| `darwin-native`   | macOS | `backends/src/darwin` | check and build only in v1 (ADR 0003)                                         |
| `linux-guest`     | macOS | `backends/src/darwin` | terminal and agent in v1 (ADR 0003, ADR 0004)                                 |
| `darwin-vm`       | macOS | `backends/src/darwin` | macOS UI work (Xcode, simulator), later                                       |

A backend that has not landed probes unavailable, so it is never selected. The Linux backend's probe also reports whether workspace and cache storage is isolated from the Podman storage root, and can refuse a shared-filesystem layout; see [storage-isolation.md](storage-isolation.md).

## How the users fit

Users are either clients or embedders (see [product.md](product.md)).

- **Clients** import only `@cell/contract` and `@cell/sdk`, plus `@cell/conformance` as a test dependency to run its fixtures against a node. **penumbra** is a client. It keeps the worktree, Git and write-back.
- **Embedders** use `@cell/contract` and the public entry points of `@cell/executor` and `@cell/backends`, never their internals. The service surface is the public handlers of `@cell/node`. **llamactl** owns the tRPC and SSH forced-command adapters, including the pinned HTTPS, SSE and authenticated SSH boundaries. It provisions the node's verification configuration and exec key, supplies trusted transport identity and host gate measurements to the handlers, and owns fleet inventory and placement. The fleet's control-credential issuing authority holds the signing keys separately from the node-local embedder role. cell never imports llamactl or penumbra.
- **Standalone** will use the same transport boundary with static configuration and local host measurements. The known single-host custody exception is described in [ADR 0006](adr/0006-close-node-service-contract.md).

## Failure and observability

- Every refusal carries a reason from a closed set in the contract. A client can always tell "did not run" from "ran and failed".
- Contract drift is detected on the first verb (`hello`) and refused (`ContractMismatchError` in the SDK).
- Every lease and refusal emits a structured event. Metrics are derived from events, not the other way round.

The verbs, exit codes and event fields are defined by the contract document, `docs/contracts/sandbox-v1.md`.
