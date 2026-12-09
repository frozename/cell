# Isolation backends

The Linux backend derives each workspace from its lease ID under the configured node-owned workspace root. The sandbox can create symlinks only inside its own workspace. Cleanup runs `rm -rf --one-file-system` through `podman unshare` on the derived workspace path; `rm` removes symlinks without following their targets.

Invocation cleanup does not trust a PID file writable by the sandbox. The backend gives each invocation a fresh marker, matches it in kernel-owned `/proc` command lines, then walks descendants from the management process and signals and verifies their process groups. A process can overwrite its own argv before inspection, which can hide the marker; a hostile process that deliberately escapes into a new session can also outlive the discovered groups. The v1 backend does not claim to detect every such daemonization pattern, so deployments that require that guarantee must retire the slot on an unverifiable cleanup.
