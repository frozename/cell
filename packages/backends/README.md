# Isolation backends

The Linux backend derives each workspace from its lease ID under the configured node-owned workspace root. The sandbox can create symlinks only inside its own workspace. Cleanup runs `rm -rf --one-file-system` through `podman unshare` on the derived workspace path; `rm` removes symlinks without following their targets.

Invocation cleanup does not trust a PID file writable by the sandbox. The backend gives each invocation a fresh marker in an inherited environment variable, matches it in kernel-owned `/proc` environments and command lines, then walks descendants from the management process and signals and verifies their process groups and individual processes. A process that clears its environment (for example with `env -i`) and starts a new session can escape invocation cleanup; lease release still kills everything by removing the unit.
