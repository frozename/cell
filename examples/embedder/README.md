# In-process embedder example

This runs one `check-m` lease against the real Linux container backend. Control calls go directly
to the node library and `createExchangeConnect` carries each data-plane verb in process. There is no
HTTPS, SSE or SSH listener. The SSH addresses and pins in the example are unused placeholders.
See the [embedding guide](../../docs/embedding.md) for the production boundary.

## Run on Linux

Use Bun 1.4.3, Git and rootless Podman with subordinate UID/GID mappings, a systemd user session
and delegated cgroups. Run as a non-root service user with at least 2 GiB of memory available for
the sandbox. Use a dedicated test account and a private, dedicated backend root. Do not share
the Podman runroot with a running node or another demo. From the repository root, install the
workspace and build the sandbox image into the store the example will use:

```bash
bun install --frozen-lockfile
demo_root="$(mktemp -d)"
export XDG_RUNTIME_DIR
: "${XDG_RUNTIME_DIR:?Start a systemd user session before running the example}"
export DBUS_SESSION_BUS_ADDRESS="unix:path=$XDG_RUNTIME_DIR/bus"

demo_podman() (
  export HOME="$demo_root/podman/home"
  export XDG_CONFIG_HOME="$demo_root/podman/config"
  export CONTAINERS_CONF="$demo_root/podman/containers.conf"
  podman --root "$demo_root/podman/root" --runroot "$XDG_RUNTIME_DIR/cell-podman" "$@"
)

mkdir -p "$demo_root"/{podman/home,podman/config,workspaces,dependencies}
mkdir -p "$XDG_RUNTIME_DIR/cell-podman"
printf '[engine]\ncgroup_manager = "systemd"\n' > "$demo_root/podman/containers.conf"
demo_podman build -f images/Containerfile -t localhost/cell-linux-sandbox:demo images/
image="$(
  demo_podman image inspect --format '{{json .RepoDigests}}' localhost/cell-linux-sandbox:demo |
    bun -e 'const ref = (await Bun.stdin.json()).find((value) => value.startsWith("localhost/cell-linux-sandbox@sha256:")); if (ref === undefined) process.exit(1); process.stdout.write(ref)'
)"
test -n "$image" && bun examples/embedder/main.ts "$demo_root" "$image"
```

The image must be available locally in that store by digest and provide Bun 1.4.3. On success
the sandbox prints `hello from cell` and exits 0. The demo stages a tiny source tree in a private
temporary directory, so it doesn't send files from your checkout or fetch dependencies. It issues
a short-lived Ed25519 bearer and a separate random exec key in memory. The SDK releases the lease
and the example closes the node before removing its client files. The dedicated backend root
holds the image, lease database and retained workspaces after exit. Keep it for inspection or
dispose of the dedicated store and root once no node owns them.

The filesystem adapter is scoped to the two private scratch roots the demo creates. It assumes
no concurrent writer can replace their paths and is not an adapter for arbitrary writable
worktrees. The catalogue and host inputs are static demo inputs. No operator or maintenance grant
is issued and no live-unit inventory is provided. A production node must measure admission inputs,
provision keys, report a real SSH peer and reconcile live units at startup. CI type-checks and
lints this example on both host platforms, and Linux CI runs it end to end with the setup above.
