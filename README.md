# cell

`cell` is a remote execution sandbox runtime. It runs commands, builds, tests and agent tools inside isolated sandboxes on a host, behind a small versioned contract.

## Layers

- **Contract** (`docs/contracts/sandbox-v1.md`, fixtures, client SDK, conformance suite): the only coupling between cell and its users.
- **Node executor**: lease-scoped exec and streaming, workspace sync, toolchain and dependency caches, per-kind policies, garbage collection and metrics.
- **Isolation backends**: rootless podman on Linux; a dedicated user plus Seatbelt on macOS for checks and builds; a Linux guest VM (Apple `container` or Lima) for terminals and agents on macOS; a macOS VM (Tart) for Xcode and simulator work, later.
- **Standalone mode**: one host, static config, simple local admission. No fleet manager required.

## Users

- **llamactl** embeds cell on its nodes and adds the fleet layer: inventory, inference-aware admission, leases and node credentials.
- **penumbra** is a client: it chooses what runs remotely and keeps worktrees, push and land on its own host.
- Anything else can use cell standalone.

Design and plan: llamactl-sandbox-platform (ARCHITECTURE.md in the maestro analyses).
