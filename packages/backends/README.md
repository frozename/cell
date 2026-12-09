# Isolation backends

## Linux rootless Podman setup

The backend expects a node-owned workspace root and dependency root that exist before a lease starts. Each lease gets a fresh directory beneath the workspace root; the dependency root is mounted read-only. The configured state root must also contain the backend's Podman state, `HOME`, and config home directories. `HOME` and config home must be writable by the service account, and the containers configuration file must be readable by Podman.

Run rootless Podman as the same service account used by the backend. Configure its cgroup manager in `containers.conf`:

```toml
[engine]
cgroup_manager = "systemd"
```

Use cgroup v2 and delegate the `cpu`, `memory`, and `pids` controllers to the service's user slice. The service account also needs subordinate UID and GID ranges registered in `/etc/subuid` and `/etc/subgid`; Podman's private user namespace uses those ranges. The runtime directory and user D-Bus session must be available to the service account.

The backend optionally accepts a `cgroupParentSlice`: a systemd slice name (for example `cell.slice`) that every isolation unit is created under, passed to Podman as `--cgroup-parent`. It defaults to none. The slice must already be installed as a unit in the service account's user manager before the first unit is created. Whether rootless Podman refuses an unknown slice or silently places the unit in an auto-created cgroup without the slice's limits is a deployment verification item; the repository's tests cover only the flag and its validation against a fake Podman binary, and do not verify the real user-manager behavior. The probe reads the probe unit's `/proc/self/cgroup` and reports the backend unavailable when the unit's cgroup does not actually sit under the configured slice.

The Linux backend derives each workspace from its lease ID under the configured node-owned workspace root. The sandbox can create symlinks only inside its own workspace. Cleanup runs `rm -rf --one-file-system` through `podman unshare` on the derived workspace path; `rm` removes symlinks without following their targets.

Invocation cleanup does not trust a PID file writable by the sandbox. The backend gives each invocation a fresh marker in an inherited environment variable, matches it in kernel-owned `/proc` environments and command lines, then walks descendants from the management process and signals and verifies their process groups and individual processes. A process that clears its environment (for example with `env -i`) and starts a new session can escape invocation cleanup; lease release still kills everything by removing the unit.

After the primary command exits, the output relays have a 200 ms grace to drain descendant output. Output written later may be dropped. `streamsClosedByBound` reports when the host drain bound or wrapper relay cutoff may have closed streams; it is diagnostic only because sandboxed code can forge the wrapper marker. Do not use this flag for protocol decisions.

`cpuS` is a diagnostic cgroup CPU usage delta measured around the primary invocation. `peakRssKiB` is a diagnostic cgroup memory peak since the invocation reset when the kernel supports resetting `memory.peak`; otherwise it is a lease-scoped upper bound. Either value is zero when unavailable. These metrics are not authoritative and must not drive security or protocol decisions. The final stderr tail is withheld until EOF so the diagnostic framing can be removed.
