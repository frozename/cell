# Isolation backends

The Linux backend derives each workspace from its lease ID under the configured node-owned workspace root. The sandbox can create symlinks only inside its own workspace. Cleanup runs `rm -rf --one-file-system` through `podman unshare` on the derived workspace path; `rm` removes symlinks without following their targets.
