# Isolation backends

The Linux backend derives each workspace from its lease ID under the configured node-owned workspace root. The sandbox can create symlinks only inside its own workspace. Cleanup runs `rm -rf --one-file-system` through `podman unshare` on the derived workspace path; `rm` removes symlinks without following their targets.

Invocation cleanup does not trust a PID file writable by the sandbox. The backend gives each invocation a fresh marker and asks Podman to inspect the kernel-owned `/proc` command lines and process-group IDs, then signals and verifies those groups through a management exec. This catches processes that stay in the invocation's process group, including after they remove or rewrite files. A hostile process that deliberately escapes into a new session can outlive that group; the v1 backend does not claim to detect every such daemonization pattern, so deployments that require that guarantee must retire the slot on an unverifiable cleanup.
