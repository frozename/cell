# cell

`cell` is a remote execution sandbox runtime. It runs commands, checks, builds and agent tools inside isolated sandboxes on a host, behind a small versioned contract.

> Status: pre-alpha. The repository holds the contract skeleton, the package layout and the tooling. No isolation backend is implemented yet: do not use cell to run untrusted code.

## What it is

- **Contract** (`packages/contract`, `docs/contracts/`): the versioned API, data-plane verbs and exit codes. It is the only coupling between cell and its users.
- **Client SDK** (`packages/sdk`) and **conformance suite** (`packages/conformance`): how users talk to cell, and how any implementation proves it honours the contract.
- **Node executor** (`packages/executor`): lease-scoped exec and streaming, workspace sync, toolchain and dependency caches, per-kind policy, garbage collection, metrics.
- **Isolation backends** (`packages/backends`): rootless podman on Linux; a dedicated user plus Seatbelt on macOS for checks and builds only; a Linux guest VM (Apple `container` or Lima) for terminals and agents on macOS; a macOS VM (Tart) later.
- **Standalone mode**: one host, static configuration, simple local admission. No fleet manager required.

## Who uses it

- **Clients** depend only on `@cell/contract` and `@cell/sdk`, plus `@cell/conformance` as a test dependency. **[penumbra](https://github.com/frozename/penumbra)** is a client: it decides what runs remotely and keeps worktrees, push and land on its own host.
- **Embedders** run a node and depend only on `@cell/contract` and the public entry points of `@cell/executor` and `@cell/backends`. **[llamactl](https://github.com/frozename/llamactl)** embeds cell on its nodes and adds the fleet layer: inventory, inference-aware admission, leases and node credentials.
- Anything else can use cell standalone.

## Development

Requires [Bun](https://bun.sh) 1.4.3.

```bash
bun install
bun run check:ci
```

## Documentation

- [docs/product.md](docs/product.md): what cell is and is not
- [docs/architecture.md](docs/architecture.md): layers, packages and allowed dependencies
- [docs/adr/](docs/adr/): architecture decision records
- [docs/contracts/](docs/contracts/): the versioned contract and its policy
- [AGENTS.md](AGENTS.md): rules for contributors and agents
- [CONTRIBUTING.md](CONTRIBUTING.md), [SECURITY.md](SECURITY.md)

## License

No license has been chosen yet. Until one is added, no rights beyond those granted by GitHub's terms of service are given.
