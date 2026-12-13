# cell

Cell runs commands in isolated workspaces on a single host. A client acquires a lease, syncs files, runs a command with streamed output and releases the lease.

> **Pre-alpha.** Use trusted workloads only. The Linux backend uses rootless Podman. The macOS backends are planned and currently report themselves unavailable.

## Try a check

Follow the [in-process Linux example](examples/embedder/README.md) to run one check against a real container. It uses a dedicated test account and private backend storage. The example calls the node library directly, so you can try the lease lifecycle before setting up network listeners.

## How it works

- **Clients** use `@cell/sdk` and `@cell/contract` to speak the [sandbox v1 protocol](docs/contracts/sandbox-v1.md). Use `@cell/conformance` to test an implementation against the contract.
- **Embedders** call `createNodeService` from `@cell/node` to manage admission, lease state and recovery. The [embedding guide](docs/embedding.md) covers pinned HTTPS, SSH and the responsibilities of the host application.
- **Execution** runs through `@cell/executor` and `@cell/backends`. The Linux backend requires an allowlist of images pinned by digest and an environment variable allowlist. The host probes the backend before advertising capacity.

Workspace sync compares manifests so an unchanged workspace needs no file transfers. A one-file edit can send just the changed file. Reusing prepared dependencies also avoids repeating installation on a cache hit.

## Development

Use [Bun](https://bun.sh) 1.4.3 and Git. The full CI check also requires Gitleaks on your PATH.

```bash
bun install --frozen-lockfile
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

MIT. See [LICENSE](LICENSE).
